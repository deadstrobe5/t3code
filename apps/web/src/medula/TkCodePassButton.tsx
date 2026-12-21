import { useEffect, type SVGProps } from "react";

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

/** The "TK" mark of TK Code (Montserrat 800 as paths), drawn in the current text colour. */
function TkMark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...props} viewBox="21.565 30.6 84.87 43.4" xmlns="http://www.w3.org/2000/svg">
      <path
        d="M34.871 74V40.33H21.565V30.6H60.462V40.33H47.156V74ZM74.014 64.373 73.342 50.624 91.981 30.6H105.471L86.927 50.774L80.094 57.869ZM63.048 74V30.6H75.162V74ZM92.184 74 78.026 56.097 86.031 47.535 106.435 74Z"
        fill="currentColor"
      />
    </svg>
  );
}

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
          <TkMark style={{ height: 11, width: "auto" }} aria-hidden="true" />
        )}
      </TooltipTrigger>
      <TooltipPopup side="bottom">{TKCODE_PASS_LABEL}</TooltipPopup>
    </Tooltip>
  );
}
