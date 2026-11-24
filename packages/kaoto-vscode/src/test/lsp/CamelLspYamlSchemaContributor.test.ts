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
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { CatalogLibraryEntry } from '@kaoto/camel-catalog/types';
import { BUNDLED_CATALOG_PATH } from '../../constants';
import { KaotoOutputChannel } from '../../extension/KaotoOutputChannel';
import {
	CAMEL_LSP_YAML_SCHEMA,
	CAMEL_LSP_YAML_SCHEMA_CONTRIBUTOR,
	CAMEL_LSP_YAML_SCHEMA_URI,
	CamelLspYamlSchemaContributor,
	toCatalogSchemaUri,
	YAML_EXTENSION_ID,
	YamlExtensionApi,
} from '../../lsp/CamelLspYamlSchemaContributor';
import { KaotoCatalogService } from '../../services/KaotoCatalogService';
import { getExtensionUri, initializeKaotoCatalogService, preserveKaotoCatalogServiceInstance } from '../utils/TestSetup';

/** A contributor registered with the fake YAML extension. */
interface Contributor {
	requestSchema: (resource: string) => string | undefined;
	requestSchemaContent: (uri: string) => Promise<string> | string;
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

	async requestCustomSchemaContent(uri: string): Promise<string | undefined> {
		return this.contributors.get(vscode.Uri.parse(uri).scheme)?.requestSchemaContent(uri);
	}
}

/** Resolves with the error a promise rejects with; fails when it resolves. */
const rejectionOf = async (promise: Promise<unknown>): Promise<Error> => {
	try {
		await promise;
	} catch (error) {
		expect(error).to.be.instanceOf(Error);
		return error as Error;
	}
	return expect.fail('Expected the promise to reject');
};

const catalogOf = (name: string, runtime: string, version: string, fileName: string): CatalogLibraryEntry => ({ name, runtime, version, fileName });

const MAIN = catalogOf('Camel Main 4.23.0', 'Main', '4.23.0', 'camel-main/4.23.0/index-1.json');
const RED_HAT = catalogOf('Camel Main 4.18.3.redhat-00005', 'Main', '4.18.3.redhat-00005', 'camel-main/4.18.3.redhat-00005/index-2.json');
const CITRUS = catalogOf('Citrus 5.2.0', 'Citrus', '5.2.0', 'citrus/5.2.0/index.json');
/** A catalog of kaoto.catalog.url, with the name of a bundled catalog and another index. */
const CUSTOM = catalogOf('Camel Main 4.23.0', 'Main', '4.23.0', 'https://catalogs.example.com/camel-main/4.23.0/index.json');

/** The Camel YAML DSL schema of a catalog, as the catalog index of Kaoto names it, without a title. */
const camelYamlDslOf = (route: string) => ({
	$schema: 'http://json-schema.org/draft-07/schema#',
	type: 'array',
	items: { properties: { [route]: { type: 'object' } } },
});

/** The files of a bundled catalog with two Camel catalogs and a Citrus catalog, which has no Camel YAML DSL schema. */
const CATALOG_FILES = {
	'index.json': { version: 1, name: 'Kaoto catalogs', definitions: [MAIN, RED_HAT, CITRUS] },
	'camel-main/4.23.0/index-1.json': { name: MAIN.name, schemas: { camelYamlDsl: { name: 'camelYamlDsl', file: 'camelYamlDsl-a.json' } } },
	'camel-main/4.23.0/camelYamlDsl-a.json': camelYamlDslOf('route-4.23.0'),
	'camel-main/4.18.3.redhat-00005/index-2.json': { name: RED_HAT.name, schemas: { camelYamlDsl: { name: 'camelYamlDsl', file: 'camelYamlDsl-b.json' } } },
	'camel-main/4.18.3.redhat-00005/camelYamlDsl-b.json': camelYamlDslOf('route-4.18.3'),
	'citrus/5.2.0/index.json': { name: CITRUS.name, schemas: {} },
};

suite('CamelLspYamlSchemaContributor', () => {
	const originalTextDocuments = Object.getOwnPropertyDescriptor(vscode.workspace, 'textDocuments');
	const originalWorkspaceFolders = Object.getOwnPropertyDescriptor(vscode.workspace, 'workspaceFolders');
	const originalGetExtension = vscode.extensions.getExtension;
	const originalIsMavenProject = KaotoCatalogService.isMavenProject;
	const originalLogError = KaotoOutputChannel.logError;
	const originalLogWarning = KaotoOutputChannel.logWarning;

	const documentOf = (filePath: string) => ({ uri: vscode.Uri.file(filePath), languageId: 'yaml' }) as unknown as vscode.TextDocument;
	const route = documentOf('/project/route.camel.yaml');
	const kamelet = documentOf('/project/source.kamelet.yaml');
	const xmlRoute = documentOf('/project/route.camel.xml');
	const ymlRoute = documentOf('/project/route.camel.yml');
	const deployment = documentOf('/project/k8s/deployment.yaml');

	let catalogRoot: vscode.Uri;
	let openDocuments: vscode.TextDocument[];
	let enabled: boolean;
	let selectedCatalog: CatalogLibraryEntry | undefined;
	let mavenFolders: string[];
	let yamlExtensionInstalled: boolean;
	let activations: number;
	let activation: () => Promise<YamlExtensionApi | undefined>;
	let api: FakeYamlExtensionApi;
	let errors: string[];
	let warnings: string[];
	let contributor: CamelLspYamlSchemaContributor;

	const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
	/** Waits until the condition holds: the YAML extension is activated, and the catalogs read, in the background. */
	const until = async (condition: () => boolean) => {
		for (let waited = 0; !condition() && waited < 5_000; waited += 5) {
			await sleep(5);
		}
		expect(condition(), 'condition met in time').to.be.true;
	};
	const registration = () => until(() => api.contributors.size > 0);
	const schemaOf = (document: vscode.TextDocument) => api.requestCustomSchema(document.uri.toString());
	const contentOf = async (uri: string) => JSON.parse((await api.requestCustomSchemaContent(uri)) ?? 'null');
	const useWorkspaceFolders = (...names: string[]) => {
		const folders = names.map((name, index) => ({ uri: vscode.Uri.file(`/workspace/${name}`), name, index }));
		Object.defineProperty(vscode.workspace, 'workspaceFolders', { get: () => folders, configurable: true });
	};

	suiteSetup(() => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kaoto-yaml-schema-'));
		for (const [relativePath, content] of Object.entries(CATALOG_FILES)) {
			const file = path.join(root, relativePath);
			fs.mkdirSync(path.dirname(file), { recursive: true });
			fs.writeFileSync(file, JSON.stringify(content));
		}
		catalogRoot = vscode.Uri.file(root);
	});

	suiteTeardown(() => {
		fs.rmSync(catalogRoot.fsPath, { recursive: true, force: true });
	});

	setup(() => {
		openDocuments = [];
		enabled = true;
		selectedCatalog = MAIN;
		mavenFolders = [];
		yamlExtensionInstalled = true;
		activations = 0;
		api = new FakeYamlExtensionApi();
		activation = () => Promise.resolve(api);
		errors = [];
		warnings = [];
		Object.defineProperty(vscode.workspace, 'textDocuments', { get: () => openDocuments, configurable: true });
		useWorkspaceFolders('project');
		KaotoCatalogService.isMavenProject = (uri: vscode.Uri) => Promise.resolve(mavenFolders.includes(uri.path));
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
		const catalogService = {
			resolveSelectedIntegrationCatalog: () => selectedCatalog,
			getDefaultIntegrationCatalog: () => RED_HAT,
		} as unknown as KaotoCatalogService;
		contributor = new CamelLspYamlSchemaContributor(() => enabled, catalogService, catalogRoot);
	});

	teardown(() => {
		Object.defineProperty(vscode.workspace, 'textDocuments', originalTextDocuments!);
		Object.defineProperty(vscode.workspace, 'workspaceFolders', originalWorkspaceFolders!);
		Object.defineProperty(vscode.extensions, 'getExtension', { value: originalGetExtension, configurable: true });
		KaotoCatalogService.isMavenProject = originalIsMavenProject;
		KaotoOutputChannel.logError = originalLogError;
		KaotoOutputChannel.logWarning = originalLogWarning;
	});

	test('starts no YAML extension while no Camel route in YAML is open', async () => {
		openDocuments = [kamelet, xmlRoute, ymlRoute, deployment];

		contributor.registerForOpenRoutes();
		await sleep(20);

		expect(activations).to.equal(0);
		expect(api.contributors).to.be.empty;
	});

	test('registers the schemas once, while a Camel route in YAML is open', async () => {
		openDocuments = [route];

		contributor.registerForOpenRoutes();
		contributor.registerForOpenRoutes();
		await registration();
		contributor.registerForOpenRoutes();
		await sleep(20);

		expect(activations).to.equal(1);
		expect([...api.contributors.keys()]).to.deep.equal([CAMEL_LSP_YAML_SCHEMA_CONTRIBUTOR]);
		expect(errors).to.be.empty;
		expect(warnings).to.be.empty;
	});

	test('gives the schemas to the open Camel routes in YAML only', async () => {
		openDocuments = [route, kamelet, xmlRoute, ymlRoute, deployment];
		contributor.registerForOpenRoutes();
		await registration();

		for (const serverEnabled of [true, false]) {
			enabled = serverEnabled;
			expect(schemaOf(route), `route, server enabled: ${serverEnabled}`).to.have.lengthOf(1);
			expect(schemaOf(kamelet), 'Kamelet').to.be.empty;
			expect(schemaOf(xmlRoute), 'route in XML').to.be.empty;
			expect(schemaOf(ymlRoute), '.camel.yml file, which Camel does not load').to.be.empty;
			expect(schemaOf(deployment), 'other YAML file').to.be.empty;
			expect(schemaOf(documentOf('/project/closed.camel.yaml')), 'route that is not open').to.be.empty;
		}
	});

	test('gives a schema that accepts any content while the Camel Language Server is enabled', async () => {
		openDocuments = [route];
		contributor.registerForOpenRoutes();
		await registration();

		expect(schemaOf(route)).to.deep.equal([CAMEL_LSP_YAML_SCHEMA_URI]);
		const schema = await contentOf(CAMEL_LSP_YAML_SCHEMA_URI);
		expect(schema).to.deep.equal(CAMEL_LSP_YAML_SCHEMA);
		expect(Object.keys(schema), 'annotations only').to.have.members(['$schema', 'title', '$comment']);
		expect(schema.title).to.equal('Kaoto Camel Language Server');
	});

	test('gives the Camel YAML DSL schema of the selected catalog while the Camel Language Server is disabled', async () => {
		enabled = false;
		openDocuments = [route];
		contributor.registerForOpenRoutes();
		await registration();

		const [uri] = schemaOf(route);

		expect(uri).to.equal('kaoto-camel-lsp://catalog/Camel%20Main%204.23.0/camelYamlDsl.json');
		expect(await contentOf(uri)).to.deep.equal({ ...camelYamlDslOf('route-4.23.0'), title: 'Camel YAML DSL (Camel Main 4.23.0)' });
	});

	test('follows kaoto.lsp.enabled and the selected catalog at each request', async () => {
		openDocuments = [route];
		contributor.registerForOpenRoutes();
		await registration();

		expect(schemaOf(route), 'enabled').to.deep.equal([CAMEL_LSP_YAML_SCHEMA_URI]);
		enabled = false;
		expect(schemaOf(route), 'disabled').to.deep.equal([toCatalogSchemaUri(MAIN.name)]);
		selectedCatalog = RED_HAT;
		expect(schemaOf(route), 'another catalog selected').to.deep.equal([toCatalogSchemaUri(RED_HAT.name)]);
		expect((await contentOf(toCatalogSchemaUri(RED_HAT.name))).items).to.deep.equal(camelYamlDslOf('route-4.18.3').items);
		enabled = true;
		expect(schemaOf(route), 'enabled again').to.deep.equal([CAMEL_LSP_YAML_SCHEMA_URI]);
	});

	test('gives the schema of the default catalog in a Maven project, as the server reads it', async () => {
		enabled = false;
		mavenFolders = ['/workspace/project'];
		openDocuments = [route];
		contributor.registerForOpenRoutes();
		await registration();

		expect(schemaOf(route), 'Maven project').to.deep.equal([toCatalogSchemaUri(RED_HAT.name)]);

		useWorkspaceFolders('project', 'routes');
		await contributor.updateMavenWindow();

		expect(schemaOf(route), 'with a folder that is not a Maven project').to.deep.equal([toCatalogSchemaUri(MAIN.name)]);
	});

	test('gives no schema while the server is disabled for a catalog without a bundled Camel YAML DSL schema', async () => {
		enabled = false;
		openDocuments = [route];
		contributor.registerForOpenRoutes();
		await registration();

		selectedCatalog = CUSTOM;
		expect(schemaOf(route), 'catalog of kaoto.catalog.url').to.be.empty;
		selectedCatalog = CITRUS;
		expect(schemaOf(route), 'Citrus catalog').to.be.empty;
		selectedCatalog = undefined;
		expect(schemaOf(route), 'no catalog').to.be.empty;
	});

	test('gives no schema while the server is disabled when the bundled catalog cannot be read', async () => {
		const catalogService = { resolveSelectedIntegrationCatalog: () => MAIN } as unknown as KaotoCatalogService;
		contributor = new CamelLspYamlSchemaContributor(() => enabled, catalogService, vscode.Uri.joinPath(catalogRoot, 'missing'));
		openDocuments = [route];
		contributor.registerForOpenRoutes();
		await registration();

		expect(warnings).to.have.lengthOf(1);
		expect(warnings[0]).to.contain('the catalog index');
		expect(schemaOf(route), 'enabled').to.deep.equal([CAMEL_LSP_YAML_SCHEMA_URI]);
		enabled = false;
		expect(schemaOf(route), 'disabled').to.be.empty;
	});

	test('rejects a schema of its scheme that names no bundled catalog', async () => {
		openDocuments = [route];
		contributor.registerForOpenRoutes();
		await registration();

		const error = await rejectionOf(contentOf(toCatalogSchemaUri('Camel Main 0.0.0')));

		expect(error.message).to.contain('Camel%20Main%200.0.0');
	});

	test('reads the Camel YAML DSL schemas of the catalog that Kaoto bundles', async () => {
		const restoreCatalogServiceInstance = preserveKaotoCatalogServiceInstance();
		const catalogService = await initializeKaotoCatalogService().finally(restoreCatalogServiceInstance);
		const camelCatalogs = catalogService.getCatalogs().filter((catalog) => !catalog.runtime.toLowerCase().includes('citrus'));
		contributor = new CamelLspYamlSchemaContributor(
			() => enabled,
			{ ...catalogService, resolveSelectedIntegrationCatalog: () => selectedCatalog } as unknown as KaotoCatalogService,
			vscode.Uri.joinPath(getExtensionUri(), BUNDLED_CATALOG_PATH),
		);
		enabled = false;
		openDocuments = [route];
		contributor.registerForOpenRoutes();
		await registration();

		expect(camelCatalogs).to.not.be.empty;
		for (const catalog of camelCatalogs) {
			selectedCatalog = catalog;
			const [uri] = schemaOf(route);
			const schema = await contentOf(uri);
			expect(schema.title, catalog.name).to.equal(`Camel YAML DSL (${catalog.name})`);
			expect(schema.type, catalog.name).to.equal('array');
		}
		expect(warnings).to.be.empty;
	});

	test('registers the schemas once the YAML extension is installed', async () => {
		yamlExtensionInstalled = false;
		openDocuments = [route];
		contributor.registerForOpenRoutes();
		await sleep(20);
		expect(api.contributors, 'without the YAML extension').to.be.empty;

		yamlExtensionInstalled = true;
		contributor.registerForOpenRoutes();
		await registration();

		expect(schemaOf(route)).to.deep.equal([CAMEL_LSP_YAML_SCHEMA_URI]);
	});

	test('logs an error when the YAML extension fails to activate', async () => {
		activation = () => Promise.reject(new Error('activation failed'));
		openDocuments = [route];

		contributor.registerForOpenRoutes();
		await until(() => errors.length > 0);

		expect(errors).to.deep.equal(['Could not give the YAML extension the schema of the Camel routes']);
	});

	test('logs a warning when the YAML extension has no registerContributor API', async () => {
		activation = () => Promise.resolve(undefined);
		openDocuments = [route];

		contributor.registerForOpenRoutes();
		await until(() => warnings.length > 0);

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
		await until(() => warnings.length > 0);

		expect(warnings).to.have.lengthOf(1);
		expect(warnings[0]).to.contain(CAMEL_LSP_YAML_SCHEMA_CONTRIBUTOR);
		expect(schemaOf(route)).to.be.empty;
	});
});
