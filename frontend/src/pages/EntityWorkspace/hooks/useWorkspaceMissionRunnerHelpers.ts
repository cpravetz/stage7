import { useEffect, useRef } from "react";

/** Runs `reset` whenever the entity id changes. */
export function useClearOnEntityChange(
  entityId: string | undefined,
  reset: () => void,
) {
  const resetRef = useRef(reset);
  resetRef.current = reset;
  useEffect(() => {
    resetRef.current();
  }, [entityId]);
}