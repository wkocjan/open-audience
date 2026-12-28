import { useState } from "react";
import { Button, buttonVariants } from "@/client/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/client/components/ui/dialog";

const TREG_URL = "https://treg.to";

/**
 * Shown on every page while treg isn't set up: a short line, and the steps in
 * a dialog. `command` is the Gateway's, which only an owner or admin can run;
 * `hint` is the Gateway's or, locally, the SDK's .dev.vars hint.
 */
export function SetupBanner({
  command,
  hint,
  isAdmin,
}: {
  command: string | null;
  hint: string | null;
  isAdmin: boolean;
}) {
  const [open, setOpen] = useState(false);
  const local = !command && !!hint?.includes(".dev.vars");
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-border bg-warning/15 px-4 py-2.5 text-sm lg:px-8">
      <p className="min-w-0 flex-1">
        <span className="font-medium">Data source isn't configured.</span>{" "}
        <span className="text-muted-foreground">
          Add a treg token to start tracking your accounts.
        </span>
      </p>
      <Button variant="outline" size="sm" onClick={() => setOpen(true)}>
        More info
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Connect treg</DialogTitle>
            <DialogDescription className="text-pretty">
              OpenAudience reads public profiles and posts through treg, billed
              to your treg balance: about $1.20 a month for 10 accounts.
            </DialogDescription>
          </DialogHeader>
          <ol className="mt-3 mb-1 grid list-decimal gap-4 pl-5 text-sm text-muted-foreground marker:text-muted-foreground">
            <li className="pl-1">
              Create a treg team, top up its balance and copy its token.
            </li>
            <li className="pl-1">
              {local ? (
                <>
                  Put it in <code className="font-mono">.dev.vars</code> as{" "}
                  <code className="font-mono">TREG_API_TOKEN</code> and restart{" "}
                  <code className="font-mono">pnpm dev</code>.
                </>
              ) : command && isAdmin ? (
                <>
                  Run this in a terminal and paste the token:
                  <code className="mt-2.5 block rounded-lg bg-foreground/5 px-3 py-2.5 font-mono text-[13px] break-all ring-1 ring-foreground/10">
                    {command}
                  </code>
                </>
              ) : command ? (
                "Ask an owner or admin of your team to add it on the Every App Gateway."
              ) : (
                hint
              )}
            </li>
            <li className="pl-1">
              Reload this page and click Read now in Settings.
            </li>
          </ol>
          <DialogFooter>
            <a
              href={TREG_URL}
              target="_blank"
              rel="noreferrer"
              className={buttonVariants()}
            >
              Get a treg token
            </a>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
