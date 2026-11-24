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
import { CatalogDefinition, CatalogLibrary, CatalogLibraryEntry } from '@kaoto/camel-catalog/types';
import { KAOTO_LSP_ENABLED_SETTING_ID } from '../constants';
import { KaotoOutputChannel } from '../extension/KaotoOutputChannel';
import { KaotoCatalogService } from '../services/KaotoCatalogService';
import { readJson } from '../utils/Vscode';
import { isCamelLspYamlRoute } from './CamelLspDocumentFilter';
import { isMavenWindow, resolveCanvasIntegrationCatalog } from './CamelLspSettings';

/** The Red Hat YAML extension, which checks Camel routes with the Camel YAML DSL schema of SchemaStore. */
export const YAML_EXTENSION_ID = 'redhat.vscode-yaml';

/** The name of the contributor and the scheme of its schemas: the YAML extension asks the contributor of that name for their content. */
export const CAMEL_LSP_YAML_SCHEMA_CONTRIBUTOR = 'kaoto-camel-lsp';

/** The schema of the Camel routes while the Camel Language Server is enabled. */
export const CAMEL_LSP_YAML_SCHEMA_URI = `${CAMEL_LSP_YAML_SCHEMA_CONTRIBUTOR}://schemas/camel-route.json`;

/**
 * A schema that accepts any content, so that the YAML extension checks the YAML syntax only. The YAML extension shows its
 * title in its status bar item and in the code lens on the first line.
 */
export const CAMEL_LSP_YAML_SCHEMA = {
	$schema: 'http://json-schema.org/draft-07/schema#',
	title: 'Kaoto Camel Language Server',
	$comment: `Kaoto checks Camel routes with the Camel Language Server. Set ${KAOTO_LSP_ENABLED_SETTING_ID} to false to check them with a Camel YAML DSL schema instead.`,
};

/** The part of the API of the YAML extension that Kaoto calls. */
export interface YamlExtensionApi {
	/**
	 * Registers a contributor that the YAML extension asks for the schema of each file that it checks, completes or hovers,
	 * and for the content of the schemas whose scheme is the name of the contributor.
	 * @returns false when a contributor of that name is registered already
	 */
	registerContributor(
		schema: string,
		requestSchema: (resource: string) => string | undefined,
		requestSchemaContent: (uri: string) => Promise<string> | string,
	): boolean;
}

/**
 * @returns the URI of the Camel YAML DSL schema of a catalog, such as
 * `kaoto-camel-lsp://catalog/Camel%20Main%204.23.0/camelYamlDsl.json`
 */
export function toCatalogSchemaUri(catalogName: string): string {
	return vscode.Uri.from({ scheme: CAMEL_LSP_YAML_SCHEMA_CONTRIBUTOR, authority: 'catalog', path: `/${catalogName}/camelYamlDsl.json` }).toString();
}

/** The Camel YAML DSL schema of a catalog that Kaoto bundles. */
interface CatalogSchema {
	/** The name of the catalog. */
	name: string;
	/** The index of the catalog, as the catalog index names it. */
	fileName: string;
	/** The URI of the schema that the YAML extension gets, from {@link toCatalogSchemaUri}. */
	uri: string;
	/** The file of the schema. */
	file: vscode.Uri;
}

/**
 * Gives the YAML extension the schema of the Camel routes in YAML that matches what Kaoto checks them with: otherwise the
 * YAML extension checks these routes with the Camel YAML DSL schema of SchemaStore, which follows the Camel version under
 * development.
 * - While the Camel Language Server is enabled, a schema that accepts any content: the server checks the routes, and the
 *   problems, completions and hovers of the schema would come twice.
 * - While it is disabled, the Camel YAML DSL schema of the catalog of the canvas, which the server would use too. A
 *   catalog of `kaoto.catalog.url` that Kaoto does not bundle keeps the schema of SchemaStore.
 *
 * A contributor wins over the schemas set in the settings of the YAML extension, not over a `$schema` key or a
 * `# yaml-language-server: $schema=` comment in the file. The YAML extension asks it for each check, completion and
 * hover, and checks the open files again when a setting changes, so a change of `kaoto.lsp.enabled` or of the selected
 * catalog applies at once.
 */
export class CamelLspYamlSchemaContributor {
	private registered = false;
	/** Whether every folder of the window is a Maven project, whose canvas uses the default catalog. */
	private mavenWindow = false;
	/** By catalog name, the Camel YAML DSL schemas of the bundled catalogs. */
	private readonly catalogSchemas = new Map<string, CatalogSchema>();

	/**
	 * @param isServerEnabled tells whether the Camel Language Server is enabled
	 * @param catalogService gives the catalog of the canvas, whose schema the routes get while the server is disabled
	 * @param catalogRoot the folder of the catalog that Kaoto bundles
	 */
	constructor(
		private readonly isServerEnabled: () => boolean,
		private readonly catalogService: KaotoCatalogService,
		private readonly catalogRoot: vscode.Uri,
	) {}

	/**
	 * Registers the schemas with the YAML extension, once, while a Camel route in YAML is open: the YAML extension starts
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
		// the YAML extension asks for the schema of a file without waiting: the catalogs and the folders are read first
		Promise.all([yamlExtension.activate(), this.loadCatalogSchemas(), this.readMavenWindow()])
			.then(([api]) => this.register(api))
			.catch((error) => KaotoOutputChannel.logError('Could not give the YAML extension the schema of the Camel routes', error));
	}

	/**
	 * Reads again whether every folder of the window is a Maven project: call it when the workspace folders change.
	 */
	async updateMavenWindow(): Promise<void> {
		if (this.registered) {
			await this.readMavenWindow();
		}
	}

	private async readMavenWindow(): Promise<void> {
		this.mavenWindow = await isMavenWindow();
	}

	/**
	 * Reads the bundled catalogs that have a Camel YAML DSL schema. When they cannot be read, the routes keep the schema of
	 * the YAML extension while the server is disabled.
	 */
	private async loadCatalogSchemas(): Promise<void> {
		try {
			const library = await readJson<CatalogLibrary>(vscode.Uri.joinPath(this.catalogRoot, 'index.json'), 'the catalog index');
			const schemas = await Promise.all((library.definitions ?? []).map((entry) => this.readCatalogSchema(entry)));
			for (const schema of schemas) {
				if (schema) {
					this.catalogSchemas.set(schema.name, schema);
				}
			}
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			KaotoOutputChannel.logWarning(`The YAML extension keeps its Camel schema while the Camel Language Server is disabled: ${reason}`);
		}
	}

	/**
	 * @returns the Camel YAML DSL schema of a catalog, none for a Citrus catalog
	 */
	private async readCatalogSchema(entry: CatalogLibraryEntry): Promise<CatalogSchema | undefined> {
		const index = vscode.Uri.joinPath(this.catalogRoot, entry.fileName);
		const definition = await readJson<CatalogDefinition>(index, `the index of the catalog ${entry.name}`);
		const file = definition.schemas?.camelYamlDsl?.file;
		if (!file) {
			return undefined;
		}
		// the files of a catalog are named relative to the folder of its index
		return { name: entry.name, fileName: entry.fileName, uri: toCatalogSchemaUri(entry.name), file: vscode.Uri.joinPath(index, '..', file) };
	}

	private register(api: YamlExtensionApi | undefined): void {
		if (typeof api?.registerContributor !== 'function') {
			KaotoOutputChannel.logWarning('The YAML extension has no registerContributor API: it checks the Camel routes with its Camel schema too.');
			return;
		}
		const registered = api.registerContributor(
			CAMEL_LSP_YAML_SCHEMA_CONTRIBUTOR,
			(resource) => this.requestSchema(resource),
			(uri) => this.requestSchemaContent(uri),
		);
		if (registered) {
			KaotoOutputChannel.logInfo(
				'The YAML extension leaves the Camel routes to the Camel Language Server while it is enabled, and checks them with the Camel YAML DSL schema of the catalog of Kaoto while it is disabled.',
			);
		} else {
			KaotoOutputChannel.logWarning(`The YAML extension has another schema contributor named ${CAMEL_LSP_YAML_SCHEMA_CONTRIBUTOR}.`);
		}
	}

	/**
	 * @param resource the URI of the file, as the YAML extension gives it
	 * @returns for an open Camel route in YAML, the schema that accepts any content while the server is enabled, and the
	 * Camel YAML DSL schema of the catalog of the canvas while it is disabled; none for the other files
	 */
	private requestSchema(resource: string): string | undefined {
		// the YAML extension matches its documents the same way
		const document = vscode.workspace.textDocuments.find((textDocument) => textDocument.uri.toString() === resource);
		if (!document || !isCamelLspYamlRoute(document)) {
			return undefined;
		}
		return this.isServerEnabled() ? CAMEL_LSP_YAML_SCHEMA_URI : this.resolveCatalogSchema()?.uri;
	}

	/**
	 * @returns the Camel YAML DSL schema of the catalog of the canvas, when Kaoto bundles that catalog: a catalog of
	 * `kaoto.catalog.url` counts only when it has the index of the bundled catalog of its name
	 */
	private resolveCatalogSchema(): CatalogSchema | undefined {
		const catalog = resolveCanvasIntegrationCatalog(this.catalogService, this.mavenWindow);
		if (!catalog) {
			return undefined;
		}
		const schema = this.catalogSchemas.get(catalog.name);
		return schema?.fileName === catalog.fileName ? schema : undefined;
	}

	/**
	 * @param uri the URI of a schema of this contributor, which {@link requestSchema} gave or a `$schema` key names
	 * @returns the content of the schema, with the name of its catalog in the title of a Camel YAML DSL schema
	 */
	private async requestSchemaContent(uri: string): Promise<string> {
		const normalized = vscode.Uri.parse(uri).toString();
		if (normalized === CAMEL_LSP_YAML_SCHEMA_URI) {
			return JSON.stringify(CAMEL_LSP_YAML_SCHEMA);
		}
		const schema = [...this.catalogSchemas.values()].find((catalogSchema) => catalogSchema.uri === normalized);
		if (!schema) {
			throw new Error(`Kaoto has no schema ${uri}`);
		}
		const content = await readJson<Record<string, unknown>>(schema.file, `the Camel YAML DSL schema of ${schema.name}`);
		return JSON.stringify({ ...content, title: `Camel YAML DSL (${schema.name})` });
	}
}
