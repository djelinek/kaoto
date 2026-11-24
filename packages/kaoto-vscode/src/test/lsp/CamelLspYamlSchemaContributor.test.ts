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
import { expect } from 'chai';
import * as vscode from 'vscode';
import { KaotoOutputChannel } from '../../extension/KaotoOutputChannel';
import {
	CAMEL_LSP_YAML_SCHEMA,
	CAMEL_LSP_YAML_SCHEMA_CONTRIBUTOR,
	CAMEL_LSP_YAML_SCHEMA_URI,
	CamelLspYamlSchemaContributor,
	YAML_EXTENSION_ID,
	YamlExtensionApi,
} from '../../lsp/CamelLspYamlSchemaContributor';

/** A contributor registered with the fake YAML extension. */
interface Contributor {
	requestSchema: (resource: string) => string | undefined;
	requestSchemaContent: (uri: string) => string;
}

/**
 * The API of the YAML extension, which keeps one contributor of each name, and asks the contributor named after the
 * scheme of a schema for its content.
 */
class FakeYamlExtensionApi implements YamlExtensionApi {
	readonly contributors = new Map<string, Contributor>();

	registerContributor(schema: string, requestSchema: Contributor['requestSchema'], requestSchemaContent: Contributor['requestSchemaContent']): boolean {
		if (this.contributors.has(schema)) {
			return false;
		}
		this.contributors.set(schema, { requestSchema, requestSchemaContent });
		return true;
	}

	requestCustomSchema(resource: string): string[] {
		return [...this.contributors.values()].map((contributor) => contributor.requestSchema(resource)).filter((uri): uri is string => !!uri);
	}

	requestCustomSchemaContent(uri: string): string | undefined {
		return this.contributors.get(vscode.Uri.parse(uri).scheme)?.requestSchemaContent(uri);
	}
}

suite('CamelLspYamlSchemaContributor', () => {
	const originalTextDocuments = Object.getOwnPropertyDescriptor(vscode.workspace, 'textDocuments');
	const originalGetExtension = vscode.extensions.getExtension;
	const originalLogError = KaotoOutputChannel.logError;
	const originalLogWarning = KaotoOutputChannel.logWarning;

	const documentOf = (filePath: string) => ({ uri: vscode.Uri.file(filePath), languageId: 'yaml' }) as unknown as vscode.TextDocument;
	const route = documentOf('/project/route.camel.yaml');
	const kamelet = documentOf('/project/source.kamelet.yaml');
	const xmlRoute = documentOf('/project/route.camel.xml');
	const ymlRoute = documentOf('/project/route.camel.yml');
	const deployment = documentOf('/project/k8s/deployment.yaml');

	let openDocuments: vscode.TextDocument[];
	let enabled: boolean;
	let yamlExtensionInstalled: boolean;
	let activations: number;
	let activation: () => Promise<YamlExtensionApi | undefined>;
	let api: FakeYamlExtensionApi;
	let errors: string[];
	let warnings: string[];
	let contributor: CamelLspYamlSchemaContributor;

	// the YAML extension is activated and the schema registered in the background
	const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
	const schemaOf = (document: vscode.TextDocument) => api.requestCustomSchema(document.uri.toString());

	setup(() => {
		openDocuments = [];
		enabled = true;
		yamlExtensionInstalled = true;
		activations = 0;
		api = new FakeYamlExtensionApi();
		activation = () => Promise.resolve(api);
		errors = [];
		warnings = [];
		Object.defineProperty(vscode.workspace, 'textDocuments', { get: () => openDocuments, configurable: true });
		Object.defineProperty(vscode.extensions, 'getExtension', {
			value: (id: string) => {
				if (id !== YAML_EXTENSION_ID) {
					return originalGetExtension(id);
				}
				const activate = () => {
					activations++;
					return activation();
				};
				return yamlExtensionInstalled ? { activate } : undefined;
			},
			configurable: true,
		});
		KaotoOutputChannel.logError = (message: string) => {
			errors.push(message);
		};
		KaotoOutputChannel.logWarning = (message: string) => {
			warnings.push(message);
		};
		contributor = new CamelLspYamlSchemaContributor(() => enabled);
	});

	teardown(() => {
		Object.defineProperty(vscode.workspace, 'textDocuments', originalTextDocuments!);
		Object.defineProperty(vscode.extensions, 'getExtension', { value: originalGetExtension, configurable: true });
		KaotoOutputChannel.logError = originalLogError;
		KaotoOutputChannel.logWarning = originalLogWarning;
	});

	test('starts no YAML extension while no Camel route in YAML is open', async () => {
		openDocuments = [kamelet, xmlRoute, ymlRoute, deployment];

		contributor.registerForOpenRoutes();
		await settle();

		expect(activations).to.equal(0);
		expect(api.contributors).to.be.empty;
	});

	test('registers the schema once, while a Camel route in YAML is open', async () => {
		openDocuments = [route];

		contributor.registerForOpenRoutes();
		contributor.registerForOpenRoutes();
		await settle();
		contributor.registerForOpenRoutes();
		await settle();

		expect(activations).to.equal(1);
		expect([...api.contributors.keys()]).to.deep.equal([CAMEL_LSP_YAML_SCHEMA_CONTRIBUTOR]);
		expect(errors).to.be.empty;
		expect(warnings).to.be.empty;
	});

	test('gives the schema to the open Camel routes in YAML only', async () => {
		openDocuments = [route, kamelet, xmlRoute, ymlRoute, deployment];
		contributor.registerForOpenRoutes();
		await settle();

		expect(schemaOf(route)).to.deep.equal([CAMEL_LSP_YAML_SCHEMA_URI]);
		expect(schemaOf(kamelet), 'Kamelet').to.be.empty;
		expect(schemaOf(xmlRoute), 'route in XML').to.be.empty;
		expect(schemaOf(ymlRoute), '.camel.yml file, which Camel does not load').to.be.empty;
		expect(schemaOf(deployment), 'other YAML file').to.be.empty;
		expect(schemaOf(documentOf('/project/closed.camel.yaml')), 'route that is not open').to.be.empty;
	});

	test('gives no schema while the Camel Language Server is disabled', async () => {
		openDocuments = [route];
		contributor.registerForOpenRoutes();
		await settle();

		enabled = false;
		expect(schemaOf(route), 'disabled').to.be.empty;

		enabled = true;
		expect(schemaOf(route), 'enabled again').to.deep.equal([CAMEL_LSP_YAML_SCHEMA_URI]);
	});

	test('gives a schema that accepts any content, with a title', async () => {
		openDocuments = [route];
		contributor.registerForOpenRoutes();
		await settle();

		const schema = JSON.parse(api.requestCustomSchemaContent(CAMEL_LSP_YAML_SCHEMA_URI) ?? 'null');

		expect(schema).to.deep.equal(CAMEL_LSP_YAML_SCHEMA);
		expect(Object.keys(schema), 'annotations only').to.have.members(['$schema', 'title', '$comment']);
		expect(schema.title).to.equal('Kaoto Camel Language Server');
	});

	test('registers the schema once the YAML extension is installed', async () => {
		yamlExtensionInstalled = false;
		openDocuments = [route];
		contributor.registerForOpenRoutes();
		await settle();
		expect(api.contributors, 'without the YAML extension').to.be.empty;

		yamlExtensionInstalled = true;
		contributor.registerForOpenRoutes();
		await settle();

		expect(schemaOf(route)).to.deep.equal([CAMEL_LSP_YAML_SCHEMA_URI]);
	});

	test('logs an error when the YAML extension fails to activate', async () => {
		activation = () => Promise.reject(new Error('activation failed'));
		openDocuments = [route];

		contributor.registerForOpenRoutes();
		await settle();

		expect(errors).to.deep.equal(['Could not give the YAML extension the schema of the Camel routes']);
	});

	test('logs a warning when the YAML extension has no registerContributor API', async () => {
		activation = () => Promise.resolve(undefined);
		openDocuments = [route];

		contributor.registerForOpenRoutes();
		await settle();

		expect(warnings).to.have.lengthOf(1);
		expect(warnings[0]).to.contain('registerContributor');
	});

	test('logs a warning when another contributor has the name', async () => {
		api.registerContributor(
			CAMEL_LSP_YAML_SCHEMA_CONTRIBUTOR,
			() => undefined,
			() => '{}',
		);
		openDocuments = [route];

		contributor.registerForOpenRoutes();
		await settle();

		expect(warnings).to.have.lengthOf(1);
		expect(warnings[0]).to.contain(CAMEL_LSP_YAML_SCHEMA_CONTRIBUTOR);
		expect(schemaOf(route)).to.be.empty;
	});
});
