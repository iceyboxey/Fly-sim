# Fly Sim

A fly learns to move like a Gorilla Tag player (two legs, no thrust: it pushes off surfaces) and chases a yellow orb. It learns live in your browser.

- **Fetch / Tag modes**: evolution strategy training in a Web Worker, brains saved in your browser.
- **Multiplayer map**: pick a username, join a Tag or No-tag room, tap the floor to send your fly somewhere.
- **Extreme mode**: 100/250/500 AI flies playing infection or normal tag in a big map.
- **WebXR (Meta Quest 3)**: be the fly (arm-swing movement), race a fly, play tag against a fly, watch flies train, join the 500-fly swarm, or play online.

## Run locally
```
npm install
npm run build
npm start        # http://localhost:3000
```
## Deploy
Render web service: build `npm install && npm run build`, start `npm start`, health check `/healthz`.
WebXR needs HTTPS, which Render provides. Open the Render link in the Meta Quest Browser and press **Enter VR**.
