/* Speed benchmark only (tests/speed): a page's own timing numbers
   (navigation and first contentful paint). Never shipped. */

export class SeijakuSpeedChild extends JSWindowActorChild {
  receiveMessage(msg) {
    if (msg.name != "timing") {
      return null;
    }
    let perf = this.contentWindow.performance;
    let n = perf.getEntriesByType("navigation")[0];
    let fcp = perf.getEntriesByType("paint").find(e => e.name == "first-contentful-paint");
    return {
      responseStart: n ? n.responseStart : null,
      dcl: n ? n.domContentLoadedEventEnd : null,
      load: n ? n.loadEventEnd : null,
      fcp: fcp ? fcp.startTime : null,
    };
  }
}
