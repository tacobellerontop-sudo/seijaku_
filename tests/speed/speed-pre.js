/* Speed benchmark only (tests/speed): loaded just before seijaku.js so
   the run can tell how long the shell's own script took to evaluate,
   and when the window finished loading (before the shell's own load
   handler starts its init). Never part of a release. */
var SeijakuSpeedT0 = Date.now();
var SeijakuSpeedLoad = null;
window.addEventListener("load", () => (SeijakuSpeedLoad = Date.now()), { once: true });
