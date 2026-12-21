import { SquareArrowOutUpRight } from "lucide-react";
import { useEffect } from "react";

import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { useThreadRouteRef } from "~/hooks/useThreadRouteTarget";
import { usePrimaryEnvironmentId } from "~/state/environments";

import {
  TKCODE_PASS_LABEL,
  ensureTkCodeStatus,
  passThreadToTkCode,
  useTkCodeStore,
} from "./tkcodePass";

/** Header button that copies the open chat to TK Code; only for this machine's own threads. */
export function TkCodePassButton() {
  const threadRef = useThreadRouteRef();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  if (threadRef === null || primaryEnvironmentId === null) return null;
  if (threadRef.environmentId !== primaryEnvironmentId) return null;
  return <TkCodePassControl threadId={threadRef.threadId} />;
}

/** The button itself, shown once the server says passing is configured. */
export function TkCodePassControl({ threadId }: { readonly threadId: string }) {
  const configured = useTkCodeStore((state) => state.configured);
  const passing = useTkCodeStore((state) => !!state.passing[threadId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks the server once whether passing is configured; the store keeps the answer.
  useEffect(() => {
    void ensureTkCodeStatus();
  }, []);

  if (configured !== true) return null;
  const onClick = () => {
    void passThreadToTkCode(threadId);
  };
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            className="shrink-0 [-webkit-app-region:no-drag]"
            variant="ghost"
            size="icon-sm"
            aria-label={TKCODE_PASS_LABEL}
            aria-busy={passing}
            data-tkcode-pass={passing ? "passing" : "idle"}
            onClick={onClick}
          />
        }
      >
        {passing ? (
          <Spinner className="size-4" aria-hidden="true" />
        ) : (
          <SquareArrowOutUpRight className="size-4" />
        )}
      </TooltipTrigger>
      <TooltipPopup side="bottom">{TKCODE_PASS_LABEL}</TooltipPopup>
    </Tooltip>
  );
}
