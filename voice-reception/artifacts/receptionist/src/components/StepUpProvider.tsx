import { createContext, useCallback, useContext, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { getStaffSession, isUnauthorizedError, verifyCode } from "@/lib/auth";
import { useToast } from "@/hooks/use-toast";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";

const StepUpContext = createContext<() => Promise<boolean>>(async () => false);

/** Resolves true once the server has a recent authenticator check. */
export const useStepUp = () => useContext(StepUpContext);

export function StepUpProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const resolver = useRef<((verified: boolean) => void) | null>(null);
  const [open, setOpen] = useState(false);
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const finish = useCallback((verified: boolean) => {
    resolver.current?.(verified);
    resolver.current = null;
    setOpen(false);
    setCode("");
    setError("");
    setBusy(false);
  }, []);

  const signedOut = useCallback(() => {
    finish(false);
    queryClient.setQueryData(["staff-session"], null);
  }, [finish, queryClient]);

  const ensureVerified = useCallback(async () => {
    try {
      const session = await getStaffSession();
      if (!session) { signedOut(); return false; }
      if (session.recentlyVerified) return true;
    } catch (err) {
      toast({ title: "Could not check your session", description: (err as Error).message, variant: "destructive" });
      return false;
    }
    resolver.current?.(false);
    setOpen(true);
    return new Promise<boolean>((resolve) => { resolver.current = resolve; });
  }, [signedOut, toast]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      await verifyCode(code);
      finish(true);
    } catch (err) {
      if (isUnauthorizedError(err)) { signedOut(); return; }
      setError((err as Error).message);
      setCode("");
      setBusy(false);
    }
  }

  return (
    <StepUpContext.Provider value={ensureVerified}>
      {children}
      <Dialog open={open} onOpenChange={(next) => { if (!next) finish(false); }}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>Confirm it is you</DialogTitle>
            <DialogDescription>Deleting needs a new code from your authenticator app. Each code works once.</DialogDescription>
          </DialogHeader>
          <form onSubmit={submit} className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="step-up-code">Authenticator code</Label>
              <Input id="step-up-code" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9 ]{6,7}"
                value={code} onChange={(e) => setCode(e.target.value)} autoFocus required data-testid="input-step-up-code" />
            </div>
            {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
            <Button type="submit" className="w-full" disabled={busy} data-testid="button-step-up-confirm">Continue</Button>
          </form>
        </DialogContent>
      </Dialog>
    </StepUpContext.Provider>
  );
}
