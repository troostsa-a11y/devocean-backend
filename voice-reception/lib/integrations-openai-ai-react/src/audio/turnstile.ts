interface Turnstile {
  render(container: HTMLElement, options: {
    sitekey: string; action: string; callback: (token: string) => void;
    "error-callback": () => void; "expired-callback": () => void;
  }): string;
  remove(id: string): void;
}

let loading: Promise<Turnstile> | undefined;
function loadWidget() {
  return loading ??= new Promise<Turnstile>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
    script.async = true;
    script.onload = () => {
      const widget = (window as Window & { turnstile?: Turnstile }).turnstile;
      if (widget) resolve(widget);
      else reject(new Error("Verification unavailable"));
    };
    script.onerror = () => reject(new Error("Verification unavailable"));
    document.head.append(script);
  }).catch(error => { loading = undefined; throw error; });
}

// Use an Invisible widget because the voice embed can be a zero-size iframe.
// Never cache a proof: Siteverify accepts each token exactly once.
export async function guestProof(sitekey: string, signal: AbortSignal): Promise<string> {
  const container = document.createElement("div");
  document.body.append(container);
  let widget: Turnstile | undefined;
  let id: string | undefined;
  let cancel: () => void;
  try {
    return await new Promise<string>((resolve, reject) => {
      cancel = () => reject(signal.reason);
      signal.addEventListener("abort", cancel, { once: true });
      if (signal.aborted) return cancel();
      void loadWidget().then(api => {
        if (signal.aborted) return;
        widget = api;
        const fail = () => reject(new Error("Guest verification failed"));
        id = api.render(container, { sitekey, action: "guest_conversation", callback: resolve,
          "error-callback": fail, "expired-callback": fail });
      }).catch(reject);
    });
  } finally {
    signal.removeEventListener("abort", cancel!);
    if (id) widget?.remove(id);
    container.remove();
  }
}
