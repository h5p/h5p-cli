const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

test('init shows the destination before creating the library', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'h5p-init-'));
  try {
    const cli = spawn(process.execPath, [require.resolve('../h5p.js'), 'utils', 'init'], {
      cwd,
      timeout: 30000
    });
    const prompts = ['name: ', 'title: ', 'description: ', '(index.js) ', 'author: ', '(MIT) ', '(yes)'];
    const answers = ['My Library', '', '', '', '', '', 'no'];
    let output = '';
    cli.stdout.setEncoding('utf8').on('data', chunk => {
      output += chunk;
      if (output.endsWith(prompts[0])) {
        prompts.shift();
        cli.stdin.write(answers.shift() + '\n');
      }
    });

    const [code] = await once(cli, 'close');
    assert.equal(code, 0, output);
    const destination = path.join(fs.realpathSync(cwd), 'My Library');
    assert.ok(output.includes(`About to write to ${destination}.`), output);
    assert.equal(fs.existsSync(destination), false);
  }
  finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
