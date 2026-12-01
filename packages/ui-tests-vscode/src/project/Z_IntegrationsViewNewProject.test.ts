/**
 * Copyright 2025 Red Hat, Inc. and/or its affiliates.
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
import { join } from 'path';
import fs from 'fs';
import {
	after,
	before,
	By,
	EditorView,
	InputBox,
	ModalDialog,
	TreeItem,
	until,
	ViewControl,
	ViewItemAction,
	ViewSection,
	VSBrowser,
	WebDriver,
} from 'vscode-extension-tester';
import { openResourcesAndWaitForActivation } from '../utils/extension';
import { expandFolderItemsInTreeStructuredView, expandViews, getKaotoViewControl, getTreeItem, getTreeItemActionButton } from '../utils/tree-view';

/**
 * This test needs to be always executed as last in suite
 */
describe('Integrations View', function () {
	this.timeout(240_000);

	const WORKSPACE_FOLDER = join(__dirname, '../../test Fixture with speci@l chars', 'kaoto-view');

	let driver: WebDriver;
	let kaotoViewContainer: ViewControl | undefined;
	let integrationsSection: ViewSection | undefined;

	before(async function () {
		driver = VSBrowser.instance.driver;
		await openResourcesAndWaitForActivation(WORKSPACE_FOLDER);

		const control = await getKaotoViewControl();
		kaotoViewContainer = control.kaotoViewContainer;
		integrationsSection = await control.kaotoView?.getContent().getSection('Integrations');
		await expandViews(control.kaotoView, 'Integrations');

		await expandFolderItemsInTreeStructuredView(integrationsSection, 'kamelets');
	});

	after(async function () {
		await kaotoViewContainer?.closeView();
		await new EditorView().closeAllEditors();
	});

	it(`'Export' button is available`, async function () {
		const exportButton = await getItemExportButton('kam1.kamelet.yaml', 'Export: File');
		expect(exportButton).to.not.be.undefined;
	});

	/**
	 * Creating the project deletes what the chosen folder holds, so the export asks first when the folder is not empty.
	 * A hidden window shows no dialogs, so this runs only in a visible one.
	 */
	describe(`Click 'Export' button for a folder that holds files`, function () {
		const OUTPUT_DIR_WITH_FILES: string = join(WORKSPACE_FOLDER, 'export-into-folder-with-files');
		const EXISTING_FILE: string = join(OUTPUT_DIR_WITH_FILES, 'existing.txt');

		before(async function () {
			if (VSBrowser.instance.isHiddenWindow) {
				this.skip();
			}
			fs.mkdirSync(OUTPUT_DIR_WITH_FILES, { recursive: true });
			fs.writeFileSync(EXISTING_FILE, 'must stay');
			const exportButton = await getItemExportButton('routes', 'Export: Folder');
			await exportButton?.click();
		});

		after(async function () {
			await fs.promises.rm(OUTPUT_DIR_WITH_FILES, { force: true, recursive: true, maxRetries: 5, retryDelay: 200 });
		});

		it('asks before deleting the files and keeps them on Cancel', async function () {
			await answerExportQuestions(OUTPUT_DIR_WITH_FILES);

			// A ModalDialog looks its element up only when it is built, so wait for the dialog to render first.
			await driver.wait(until.elementLocated(By.className('monaco-dialog-box')), 10_000, 'Modal Dialog was not rendered');
			const dialog = new ModalDialog();
			await driver.wait(async () => await dialog.isDisplayed(), 10_000, 'Modal Dialog was not displayed properly!');
			expect(await dialog.getMessage()).to.include('WILL BE DELETED');
			await dialog.pushButton('Cancel');
			await driver.wait(until.stalenessOf(dialog), 2_500, 'Dialog did not disappear');

			expect(fs.readFileSync(EXISTING_FILE, 'utf8')).to.equal('must stay');
			expect(fs.existsSync(join(OUTPUT_DIR_WITH_FILES, 'pom.xml')), 'Cancel must not create the project').to.be.false;
		});
	});

	describe(`Click 'Export' button`, function () {
		const PROJECT_OUTPUT_DIR: string = join(WORKSPACE_FOLDER, 'quarkus-export-example');

		let exportButton: ViewItemAction | undefined;
		let originalWindowHandle: string;
		let originalWindowHandles: string[];

		before(async function () {
			originalWindowHandle = await driver.getWindowHandle();
			originalWindowHandles = await driver.getAllWindowHandles();
			fs.mkdirSync(PROJECT_OUTPUT_DIR, { recursive: true });
			exportButton = await getItemExportButton('routes', 'Export: Folder');
			await exportButton?.click();
		});

		after(async function () {
			// Export opens the project in a new window, which keeps the directory in use on Windows.
			try {
				await new EditorView().closeAllEditors();
				for (const windowHandle of await driver.getAllWindowHandles()) {
					if (!originalWindowHandles.includes(windowHandle)) {
						await driver.switchTo().window(windowHandle);
						await driver.close();
					}
				}
			} finally {
				try {
					await driver.switchTo().window(originalWindowHandle);
				} finally {
					// Async removal retries Windows permission errors that Node 24's rmSync can fail on immediately.
					await fs.promises.rm(PROJECT_OUTPUT_DIR, { force: true, recursive: true, maxRetries: 5, retryDelay: 200 });
				}
			}
		});

		// prettier-ignore
		it(`Create a new Quarkus project`, async function () { // NOSONAR - multi-step UI wizard flow; each await throws on failure, and waitUntilNewCamelProjectHasCrucialFiles() asserts project structure via driver.wait
			// The output folder is empty, so the export creates the project without asking first.
			await answerExportQuestions(PROJECT_OUTPUT_DIR);

			await waitUntilNewCamelProjectHasCrucialFiles();
			await driver.wait(
				async () => (await driver.getAllWindowHandles()).some((handle) => !originalWindowHandles.includes(handle)),
				30_000,
				'Exported project window was not opened',
			);
		});

		/**
		 * The DataMapper context of the exported routes has to survive the export: `camel export` carries
		 * neither the `.kaoto` file nor the schemas and stylesheets in subfolders, so the extension copies
		 * them afterwards. The fixture under `routes/` holds entries for a YAML and an XML route plus one
		 * entry no route references, which must not be carried over.
		 */
		it('carries the DataMapper metadata and its resources over', async function () {
			const exportedKaotoFile = join(PROJECT_OUTPUT_DIR, '.kaoto');
			await driver.wait(async () => fs.existsSync(exportedKaotoFile), 60_000, 'The exported project has no .kaoto metadata file', 2_000);

			const metadata = JSON.parse(fs.readFileSync(exportedKaotoFile, 'utf-8'));
			expect(Object.keys(metadata), 'only the entries of the exported routes may be written').to.have.members(['log-2614', 'log-2626']);
			expect(metadata['log-2614'].xsltPath, 'the path has to be rewritten against the exported classpath root').to.equal('xslt/mapping.xsl');

			const resourcesDir = join(PROJECT_OUTPUT_DIR, 'src', 'main', 'resources');
			expect(fs.existsSync(join(resourcesDir, 'xslt', 'mapping.xsl')), 'the referenced XSLT has to be copied').to.be.true;
			expect(fs.existsSync(join(resourcesDir, 'schemas', 'order.xsd')), 'the referenced source schema has to be copied').to.be.true;
			expect(fs.existsSync(join(resourcesDir, 'schemas', 'shipment.xsd')), 'the referenced target schema has to be copied').to.be.true;
			expect(fs.existsSync(join(resourcesDir, 'xslt', 'orphan.xsl')), 'a resource of a non-exported entry must not be copied').to.be.false;
		});

		async function waitUntilNewCamelProjectHasCrucialFiles(): Promise<void> {
			// expand folders
			await expandFolderItemsInTreeStructuredView(integrationsSection, 'quarkus-export-example', 'src', 'main', 'resources', 'camel');
			await driver.wait(
				async function () {
					return (
						fs.existsSync(join(PROJECT_OUTPUT_DIR, 'pom.xml')) &&
						fs.existsSync(join(PROJECT_OUTPUT_DIR, 'src', 'main', 'resources', 'camel', 'root-route.camel.yaml')) &&
						fs.existsSync(join(PROJECT_OUTPUT_DIR, 'src', 'main', 'resources', 'application.properties')) &&
						fs.existsSync(join(PROJECT_OUTPUT_DIR, 'src', 'main', 'resources', 'kamelets', 'rootKam-sink.kamelet.yaml')) &&
						fs.existsSync(join(PROJECT_OUTPUT_DIR, 'src', 'main', 'docker', 'Dockerfile')) &&
						fs.existsSync(join(PROJECT_OUTPUT_DIR, 'src', 'main', 'jkube', 'deployment.yml'))
					);
				},
				240_000,
				`New Camel Project was not created properly!`,
				5_000,
			);
		}
	});

	/** Answer the questions of the Export command: the Quarkus runtime, the default GAV and the output folder. */
	async function answerExportQuestions(outputFolder: string): Promise<void> {
		// runtime selection
		let input = await InputBox.create(30_000);
		await input.setText('quarkus');
		await input.confirm();

		// GAV selection
		input = await InputBox.create(30_000);
		await input.confirm();

		// specify new project output dir
		input = await InputBox.create(30_000);
		await input.setText(outputFolder);
		await input.confirm();

		const nextButton = await input.findElement(By.className('monaco-button'));
		if (nextButton && (await nextButton.getText()) === 'Select') {
			/**
			 * when the provided path is not exactly formatted to the OS specificities, there is first a `Select` button and then a `Confirm`
			 * see also see https://github.com/redhat-developer/vscode-extension-tester/issues/1778
			 */
			await input.confirm();
		}
	}

	async function getItemExportButton(treeItemLabel: string, action: string): Promise<ViewItemAction | undefined> {
		let exportButton: ViewItemAction | undefined = undefined;
		await driver.wait(
			async () => {
				try {
					const item = await getTreeItem(driver, integrationsSection, treeItemLabel, 5_000);
					await item?.click();
					exportButton = await getTreeItemActionButton(kaotoViewContainer, item as TreeItem, action);
					return exportButton !== undefined;
				} catch (error) {
					return undefined;
				}
			},
			15_000,
			`Cannot get 'Export' action button for a '${treeItemLabel}'`,
		);
		return exportButton;
	}
});
