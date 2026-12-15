import type { Dispatch, SetStateAction } from "react";
import type { PendingInteraction } from "../../utils/missionRoomHelpers";

export interface PermissionSectionProps {
  pending: PendingInteraction;
  permissionScope: string;
  setPermissionScope: Dispatch<SetStateAction<string>>;
}

/** The mcp_permission request details: publisher, trust, data classes, credentials and scope. */
export function PermissionSection({
  pending,
  permissionScope,
  setPermissionScope,
}: PermissionSectionProps) {
  const permission = pending.permission;
  if (pending.kind !== "mcp_permission" || !permission) return null;
  return (
    <div style={{ marginTop: 10 }}>
      <h3 style={{ margin: "4px 0" }}>{permission.toolName}</h3>
      {permission.publisher && <div>Publisher: {permission.publisher}</div>}
      {permission.trustTier && <div>Trust tier: {permission.trustTier}</div>}
      {permission.sideEffectClass && (
        <div>Effect: {permission.sideEffectClass.replace(/_/g, " ")}</div>
      )}
      <div>
        Data shared:{" "}
        {permission.dataClasses.length
          ? permission.dataClasses.join(", ")
          : "No task data specified"}
      </div>
      <div>
        Credentials:{" "}
        {permission.credentials.needed
          ? `${permission.credentials.keys.join(", ") || "required"}${permission.credentials.source ? ` (${permission.credentials.source})` : ""}`
          : "None required"}
      </div>
      <p style={{ whiteSpace: "pre-wrap" }}>{permission.explanation}</p>
      {permission.toolDescription && (
        <p className="muted">
          Publisher description (unverified): {permission.toolDescription}
        </p>
      )}
      {permission.availableScopes.length > 1 && (
        <label>
          Permission scope
          <select
            value={permissionScope || permission.defaultScope}
            onChange={(event) => setPermissionScope(event.target.value)}
            style={{ display: "block", marginTop: 4 }}
          >
            {permission.availableScopes.map((scope) => (
              <option key={scope} value={scope}>
                {scope.replace(/_/g, " ")}
              </option>
            ))}
          </select>
        </label>
      )}
      {permission.expiresAt && (
        <div className="muted">
          Request expires {new Date(permission.expiresAt).toLocaleString()}.
        </div>
      )}
    </div>
  );
}
