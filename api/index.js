'use strict';

// Vercel serverless entry point.
//
// Every non-static request is rewritten here (see vercel.json) and handled by
// the exact same request handler that powers the standalone `node server.js`.
// Static frontend files are served by Vercel directly from /public.
//
// Vercel's filesystem is read-only except for /tmp, so the offline library
// (downloads + local uploads) is stored there. That means downloads work, but
// only for the lifetime of a warm function instance — they are not durable on
// serverless. Run `npm start` on a VPS/your own machine for a persistent library.

if (!process.env.DATA_DIR) process.env.DATA_DIR = '/tmp/sonora-data';

const { handleRequest } = require('../server.js');

module.exports = (req, res) => handleRequest(req, res);
