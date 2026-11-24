/**
 * Copyright 2026 Red Hat, Inc. and/or its affiliates.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *        http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */
import * as vscode from 'vscode';
import { KAOTO_LSP_ENABLED_SETTING_ID } from '../constants';
import { KaotoOutputChannel } from '../extension/KaotoOutputChannel';
import { isCamelLspYamlRoute } from './CamelLspDocumentFilter';

/** The Red Hat YAML extension, which checks Camel routes with the Camel YAML DSL schema of SchemaStore. */
export const YAML_EXTENSION_ID = 'redhat.vscode-yaml';

/** The name of the contributor and the scheme of its schema: the YAML extension asks the contributor of that name for the content. */
export const CAMEL_LSP_YAML_SCHEMA_CONTRIBUTOR = 'kaoto-camel-lsp';

export const CAMEL_LSP_YAML_SCHEMA_URI = `${CAMEL_LSP_YAML_SCHEMA_CONTRIBUTOR}://schemas/camel-route.json`;

/**
 * A schema that accepts any content, so that the YAML extension checks the YAML syntax only. The YAML extension shows its
 * title in its status bar item and in the code lens on the first line.
 */
export const CAMEL_LSP_YAML_SCHEMA = {
	$schema: 'http://json-schema.org/draft-07/schema#',
	title: 'Kaoto Camel Language Server',
	$comment: `Kaoto checks Camel routes with the Camel Language Server. Set ${KAOTO_LSP_ENABLED_SETTING_ID} to false to check them with the schema of the YAML extension again.`,
};

/** The part of the API of the YAML extension that Kaoto calls. */
export interface YamlExtensionApi {
	/**
	 * Registers a contributor that the YAML extension asks for the schema of each file that it checks, completes or hovers.
	 * @returns false when a contributor of that name is registered already
	 */
	registerContributor(schema: string, requestSchema: (resource: string) => string | undefined, requestSchemaContent: (uri: string) => string): boolean;
}

/**
 * Gives the YAML extension a schema that accepts any content for the Camel routes in YAML while the Camel Language Server
 * is enabled: otherwise the YAML extension checks these routes with the Camel YAML DSL schema of SchemaStore too, and
 * their problems, completions and hovers come twice.
 *
 * A contributor wins over the schemas set in the settings of the YAML extension, not over a `$schema` key or a
 * `# yaml-language-server: $schema=` comment in the file. The YAML extension asks it for each check, completion and
 * hover, and checks the open files again when a setting changes, so a change of `kaoto.lsp.enabled` applies at once.
 */
export class CamelLspYamlSchemaContributor {
	private registered = false;

	/**
	 * @param isServerEnabled tells whether the Camel Language Server is enabled
	 */
	constructor(private readonly isServerEnabled: () => boolean) {}

	/**
	 * Registers the schema with the YAML extension, once, while a Camel route in YAML is open: the YAML extension starts
	 * for that route anyway, and Kaoto starts it in no other window. Call it again when a Camel route opens, and when an
	 * extension is installed or enabled.
	 */
	registerForOpenRoutes(): void {
		if (this.registered || !vscode.workspace.textDocuments.some((document) => isCamelLspYamlRoute(document))) {
			return;
		}
		const yamlExtension = vscode.extensions.getExtension<YamlExtensionApi | undefined>(YAML_EXTENSION_ID);
		if (!yamlExtension) {
			return;
		}
		this.registered = true;
		Promise.resolve(yamlExtension.activate())
			.then((api) => this.register(api))
			.catch((error) => KaotoOutputChannel.logError('Could not give the YAML extension the schema of the Camel routes', error));
	}

	private register(api: YamlExtensionApi | undefined): void {
		if (typeof api?.registerContributor !== 'function') {
			KaotoOutputChannel.logWarning('The YAML extension has no registerContributor API: it checks the Camel routes with its Camel schema too.');
			return;
		}
		const content = JSON.stringify(CAMEL_LSP_YAML_SCHEMA);
		const registered = api.registerContributor(
			CAMEL_LSP_YAML_SCHEMA_CONTRIBUTOR,
			(resource) => this.requestSchema(resource),
			() => content,
		);
		if (registered) {
			KaotoOutputChannel.logInfo('The YAML extension leaves the Camel routes to the Camel Language Server while it is enabled.');
		} else {
			KaotoOutputChannel.logWarning(`The YAML extension has another schema contributor named ${CAMEL_LSP_YAML_SCHEMA_CONTRIBUTOR}.`);
		}
	}

	/**
	 * @param resource the URI of the file, as the YAML extension gives it
	 * @returns the schema for an open Camel route in YAML while the server is enabled, none for the other files
	 */
	private requestSchema(resource: string): string | undefined {
		if (!this.isServerEnabled()) {
			return undefined;
		}
		// the YAML extension matches its documents the same way
		const document = vscode.workspace.textDocuments.find((textDocument) => textDocument.uri.toString() === resource);
		return document && isCamelLspYamlRoute(document) ? CAMEL_LSP_YAML_SCHEMA_URI : undefined;
	}
}
