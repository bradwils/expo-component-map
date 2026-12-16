/**
 * Launches the INSTALLED VS Code (no download) with the extension under
 * development, opens the basic-app fixture as the workspace, and runs
 * ./suite/index.ts inside the extension host.
 *
 * Override the binary with VSCODE_EXECUTABLE=/path/to/Code if needed.
 */
import * as fs from 'fs';
import * as path from 'path';
import { runTests } from '@vscode/test-electron';

async function main(): Promise<void> {
  const vscodeExecutablePath = process.env.VSCODE_EXECUTABLE ?? '/Applications/Visual Studio Code.app/Contents/MacOS/Code';
  if (!fs.existsSync(vscodeExecutablePath)) {
    throw new Error(`VS Code binary not found at ${vscodeExecutablePath}. Set VSCODE_EXECUTABLE.`);
  }
  // out/test/integration -> extension root
  const extensionDevelopmentPath = path.resolve(__dirname, '..', '..', '..');
  const extensionTestsPath = path.resolve(__dirname, 'suite', 'index');
  const workspace = path.join(extensionDevelopmentPath, 'test', 'fixtures', 'basic-app');
  const scratch = path.join(extensionDevelopmentPath, '.vscode-test');

  await runTests({
    vscodeExecutablePath,
    extensionDevelopmentPath,
    extensionTestsPath,
    launchArgs: [
      workspace,
      '--disable-extensions',
      '--disable-workspace-trust',
      '--skip-welcome',
      '--skip-release-notes',
      // Separate profile so this works even while your normal VS Code is open.
      `--user-data-dir=${path.join(scratch, 'user-data')}`,
      `--extensions-dir=${path.join(scratch, 'extensions')}`,
    ],
  });
}

main().catch((err) => {
  console.error('Integration tests failed:', err);
  process.exit(1);
});
