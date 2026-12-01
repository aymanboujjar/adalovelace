type Callbacks = {
  microphone: (enabled: boolean) => Promise<unknown>;
  signal: (action: "press" | "release") => Promise<unknown>;
  state: (state: "idle" | "preparing" | "listening" | "sending") => void;
  error: (error: unknown) => void;
};

/** Serialize publication and release, including release during permission prompts. */
export function createPushToTalk(callbacks: Callbacks) {
  let held = false;
  let pending = false;
  let pressed = false;
  let operation: Promise<void> = Promise.resolve();

  const release = () => {
    if (!pending) return operation;
    held = false;
    operation = operation.then(async () => {
      if (!pending) return;
      callbacks.state("sending");
      try { await callbacks.microphone(false); }
      catch (error) { callbacks.error(error); }
      try { if (pressed) await callbacks.signal("release"); }
      catch (error) { callbacks.error(error); }
      finally {
        pressed = false;
        pending = false;
        callbacks.state("idle");
      }
    });
    return operation;
  };

  const press = () => {
    if (pending) return operation;
    held = true;
    pending = true;
    callbacks.state("preparing");
    operation = operation.then(async () => {
      try {
        await callbacks.microphone(true);
        if (!held) return;
        await callbacks.signal("press");
        pressed = true;
        if (held) callbacks.state("listening");
      } catch (error) {
        held = false;
        callbacks.error(error);
        void release();
      }
    });
    return operation;
  };
  /**
   * Publish the mic once on connect, then mute it, so the first press only unmutes
   * (instant) instead of waiting for permission + track publication.
   */
  const prepare = () => {
    operation = operation.then(async () => {
      if (pending) return;
      try {
        await callbacks.microphone(true);
        if (!pending) await callbacks.microphone(false);
      } catch (error) {
        callbacks.error(error);
      }
    });
    return operation;
  };
  return { press, release, prepare };
}
