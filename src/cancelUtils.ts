import * as vscode from "vscode";

export class CancelablePromise<T> implements Promise<T> {
  readonly [Symbol.toStringTag] = "Promise";
  private readonly controller = new AbortController();
  private readonly inner: Promise<T>;

  constructor(executor: (signal: AbortSignal) => Promise<T>) {
    this.inner = executor(this.controller.signal);
  }

  cancel(): void {
    this.controller.abort();
  }

  get cancelled(): boolean {
    return this.controller.signal.aborted;
  }

  /** Link this promise to a parent signal. If the parent is already aborted,
   *  cancels immediately. Otherwise listens once and cancels when it fires.
   *  Returns `this` for fluent chaining: `getFileAtRevision(...).withParent(signal)` */
  withParent(parentSignal: AbortSignal): this {
    if (parentSignal.aborted) {
      this.cancel();
    } else {
      parentSignal.addEventListener("abort", () => this.cancel(), {
        once: true,
      });
    }
    return this;
  }

  then<R1 = T, R2 = never>(
    onfulfilled?: ((v: T) => R1 | PromiseLike<R1>) | null,
    onrejected?: ((r: unknown) => R2 | PromiseLike<R2>) | null,
  ): Promise<R1 | R2> {
    return this.inner.then(onfulfilled, onrejected);
  }

  catch<R = never>(
    onrejected?: ((r: unknown) => R | PromiseLike<R>) | null,
  ): Promise<T | R> {
    return this.inner.catch(onrejected);
  }

  finally(onfinally?: (() => void) | null): Promise<T> {
    return this.inner.finally(onfinally);
  }
}

export interface SecurityKeyCallbacks {
  onSecurityKeyPrompt?: () => void;
  onSecurityKeyDone?: () => void;
  /** Called when SSH needs interactive input (PIN, passphrase, host-key confirm). */
  onSshAskPass?: (prompt: string) => Promise<string | undefined>;
}

/**
 * Progress wrapper for git remote operations that may require a security key
 * touch.  Follows the same quiet-then-escalate pattern as withCancelableProgress,
 * but interrupts with a "Touch your security key" notification when SSH asks
 * for user presence, then restarts the quiet timer after the touch.
 */
export async function withGitRemoteProgress<T>(
  title: string,
  task: (
    token: vscode.CancellationToken,
    securityKey: Required<SecurityKeyCallbacks>,
  ) => Promise<T>,
): Promise<T> {
  const cts = new vscode.CancellationTokenSource();

  let dismissProgress: (() => void) | undefined;
  let escalationTimeout: ReturnType<typeof setTimeout> | undefined;

  const dismissCurrent = () => {
    dismissProgress?.();
    dismissProgress = undefined;
    if (escalationTimeout !== undefined) {
      clearTimeout(escalationTimeout);
      escalationTimeout = undefined;
    }
  };

  const startQuietProgress = () => {
    dismissCurrent();

    const scDone = new Promise<void>((r) => {
      dismissProgress = r;
    });
    void vscode.window.withProgress(
      { location: vscode.ProgressLocation.SourceControl, title },
      () => scDone,
    );

    escalationTimeout = setTimeout(() => {
      escalationTimeout = undefined;
      dismissProgress?.();
      const notifDone = new Promise<void>((r) => {
        dismissProgress = r;
      });
      void vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title,
          cancellable: true,
        },
        (_progress, notifToken) => {
          notifToken.onCancellationRequested(() => cts.cancel());
          return notifDone;
        },
      );
    }, 5000);
  };

  startQuietProgress();

  const securityKey: Required<SecurityKeyCallbacks> = {
    onSecurityKeyPrompt() {
      dismissCurrent();
      const keyDone = new Promise<void>((r) => {
        dismissProgress = r;
      });
      void vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: "Touch your security key",
        },
        () => keyDone,
      );
    },
    onSecurityKeyDone() {
      startQuietProgress();
    },
    async onSshAskPass(prompt: string) {
      dismissCurrent();
      const isSecret = /\b(pin|passphrase|password)\b/i.test(prompt);
      const response = await vscode.window.showInputBox({
        prompt,
        password: isSecret,
        ignoreFocusOut: true,
      });
      if (response !== undefined) {
        // After PIN/passphrase entry, SSH will ask for a touch next
        if (isSecret) {
          securityKey.onSecurityKeyPrompt();
        } else {
          startQuietProgress();
        }
      }
      return response;
    },
  };

  try {
    return await task(cts.token, securityKey);
  } finally {
    dismissCurrent();
    cts.dispose();
  }
}

export async function withCancelableProgress<T>(
  title: string,
  task: (token: vscode.CancellationToken) => Promise<T>,
): Promise<T> {
  const cts = new vscode.CancellationTokenSource();
  const taskPromise = task(cts.token);

  // Resolves when we want the source control spinner to disappear
  let dismissScProgress: () => void;
  const scDone = new Promise<void>((r) => {
    dismissScProgress = r;
  });

  // Show quietly in source control immediately
  void vscode.window.withProgress(
    { location: vscode.ProgressLocation.SourceControl, title },
    () => scDone,
  );

  // After 5s, if still running, dismiss source control and escalate to notification
  const timeout = setTimeout(() => {
    dismissScProgress();
    void vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title,
        cancellable: true,
      },
      (_progress, notifToken) => {
        notifToken.onCancellationRequested(() => cts.cancel());
        return taskPromise;
      },
    );
  }, 5000);

  try {
    return await taskPromise;
  } finally {
    clearTimeout(timeout);
    dismissScProgress!();
    cts.dispose();
  }
}
