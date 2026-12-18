'use strict';
// The host runs the app as a function: every request comes in here and the app's own
// handler answers it, so the same code serves a laptop and the deployment.
const app = require('../src/server');

module.exports = function vercelHandler(req, res) {
  return app.handler(req, res);
};
