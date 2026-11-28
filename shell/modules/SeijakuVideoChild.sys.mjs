/* Seijaku: silent videos stop in background tabs.

   Heavy pages (news front pages above all) autoplay several muted
   videos at once, some of them 4K, and keep playing them while their
   tab is in the background. The engine's own "suspend background video
   decoding" doesn't catch these (the performance benchmark in
   tests/perf measured CNN's six muted videos keeping a full processor
   core busy in a background tab), so Seijaku does what Chromium does:
   a playing video with no sound is paused once its page has been
   hidden for a few seconds, and played again when the page shows.

   Videos with sound keep playing (background music, a talk you are
   listening to), and so do live camera streams (srcObject). The actor
   only wakes on the page's own visibilitychange event, in every frame.
   Off with seijaku.media.pauseHiddenVideo (Settings > Performance). */

import { setTimeout, clearTimeout } from "resource://gre/modules/Timer.sys.mjs";

const PREF = "seijaku.media.pauseHiddenVideo";
const DELAY_MS = 5000;

export class SeijakuVideoChild extends JSWindowActorChild {
  constructor() {
    super();
    this._paused = new Set();
    this._timer = null;
  }

  handleEvent(event) {
    if (event.type != "visibilitychange") {
      return;
    }
    let doc = this.document;
    if (doc.hidden) {
      if (!Services.prefs.getBoolPref(PREF, true)) {
        return;
      }
      clearTimeout(this._timer);
      this._timer = setTimeout(() => this.pauseSilent(), DELAY_MS);
    } else {
      clearTimeout(this._timer);
      this._timer = null;
      this.resume();
    }
  }

  pauseSilent() {
    this._timer = null;
    let doc = this.document;
    if (!doc?.hidden) {
      return;
    }
    for (let video of doc.querySelectorAll("video")) {
      if (video.paused || video.ended || video.srcObject) {
        continue;
      }
      let silent = video.muted || video.volume == 0 || video.mozHasAudio === false;
      if (!silent) {
        continue;
      }
      try {
        video.pause();
        this._paused.add(video);
      } catch (e) {}
    }
  }

  resume() {
    for (let video of this._paused) {
      if (video.isConnected && video.paused) {
        video.play()?.catch?.(() => {});
      }
    }
    this._paused.clear();
  }

  didDestroy() {
    clearTimeout(this._timer);
    this._paused.clear();
  }
}
