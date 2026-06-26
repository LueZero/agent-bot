// @earendil-works/pi-ai ships dist/index.js but dist/index.d.ts is absent
// from the installed package. This ambient shim lets local tsc pass.
// Docker builds are unaffected; the runtime exports are correct.
declare module '@earendil-works/pi-ai';
