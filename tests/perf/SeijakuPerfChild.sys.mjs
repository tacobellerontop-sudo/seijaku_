/* Benchmark only (tests/perf): reads a page's own timing numbers and
   the Speedometer result for the driver in perf.js. Never shipped. */

export class SeijakuPerfChild extends JSWindowActorChild {
  receiveMessage(msg) {
    let win = this.contentWindow;
    let doc = this.document;
    if (msg.name == "nav") {
      let n = win.performance.getEntriesByType("navigation")[0];
      return n ? { load: n.loadEventEnd, dcl: n.domContentLoadedEventEnd } : null;
    }
    if (msg.name == "speedometer") {
      return {
        hash: String(win.location.hash),
        score: String(doc.querySelector("#result-number")?.textContent || ""),
      };
    }
    return null;
  }
}
