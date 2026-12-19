/**
 * Types for /vendor/xterm.mjs, which the daemon serves from node_modules/@xterm/xterm. Web modules import it as
 * "../vendor/xterm.mjs" (from /js/ that resolves to /vendor/ in the browser and to this file for the compiler).
 */
export { Terminal } from "@xterm/xterm";
