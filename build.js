// Builds the single-file game page: node build.js [outfile]
// FLYSIM_SERVER (e.g. https://fly-sim.onrender.com) bakes a default multiplayer server into the page
// (needed when the page is opened from disk; when served by server.js it uses its own address).
const fs = require('fs');
const path = require('path');
const rd = (f) => fs.readFileSync(path.join(__dirname, f), 'utf8');
const lib = rd('lib.js').replace("if (typeof module !== 'undefined') module.exports = GTAG_LIB;", '');
const starter = JSON.parse(rd('starter_brain.json')).theta;
const client = rd('client.js').replace('__STARTER__', starter);
const xr = fs.existsSync(path.join(__dirname, 'xr.js')) ? rd('xr.js') : '';
const three = rd('node_modules/three/build/three.min.js');
let html = rd('template.html')
  .replace('/*LIB*/', () => lib).replace('/*CLIENT*/', () => client)
  .replace('/*XR*/', () => xr).replace('/*INIT*/', () => rd('init.js')).replace('/*THREE*/', () => three);
html = html.split('__FLYSIM_SERVER__').join(process.env.FLYSIM_SERVER || '');
const out = process.argv[2] || path.join(__dirname, 'public', 'index.html');
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, html);
console.log('built', out, Math.round(html.length / 1024) + ' KB');
