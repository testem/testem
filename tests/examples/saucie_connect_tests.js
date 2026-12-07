import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { expect } from "chai";
import { fileURLToPath } from "node:url";
const require = createRequire(import.meta.url);
const saucie = require("saucie");
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

describe('saucie', function() {
  it('exposes the connect and disconnect APIs used by the Sauce Labs hooks', function() {
    expect(saucie.connect).to.be.a('function');
    expect(saucie.disconnect).to.be.a('function');
  });
});

describe('saucie-connect hook', function() {
  it('requests detached startup with API readiness and a pid file', function() {
    var source = fs.readFileSync(
      path.join(__dirname, '../../examples/saucelabs/saucie-connect.js'),
      'utf8'
    );

    expect(source).to.match(/detached:\s*true/);
    expect(source).to.match(/waitForApiReady:\s*true/);
    expect(source).to.match(/pidfile:/);
  });
});
