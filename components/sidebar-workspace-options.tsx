"use client";

import { Check } from "lucide-react";
import { Button } from "@/components/ui/button";

export type SidebarWorkspace = {
  id: string;
  name: string;
  baseCurrency: string;
  role: string;
};

function workspaceMark(isSwitching: boolean, isCurrent: boolean) {
  if (isSwitching) return <span className="sb-workspace-spinner" aria-hidden="true" />;
  return isCurrent ? <Check className="sb-workspace-check" size={15} aria-hidden="true" /> : null;
}

export function SidebarWorkspaceOptions({
  workspaces, isLoading, isError, currentWorkspaceId, switchingWorkspaceId, onSwitch,
}: Readonly<{
  workspaces?: SidebarWorkspace[];
  isLoading: boolean;
  isError: boolean;
  currentWorkspaceId?: string | null;
  switchingWorkspaceId: string | null;
  onSwitch: (workspace: SidebarWorkspace) => Promise<void>;
}>) {
  if (isLoading) return (
    <div className="sb-user-menu-item sb-user-menu-loading">
      <span className="sb-workspace-spinner" />{" "}
      Loading...
    </div>
  );
  if (isError) return <div className="sb-user-menu-item">Workspaces could not be loaded.</div>;
  return workspaces?.map((workspace) => {
    const isCurrent = workspace.id === currentWorkspaceId;
    const isSwitching = switchingWorkspaceId === workspace.id;
    return (
      <Button
        key={workspace.id}
        className={`sb-user-menu-item sb-user-menu-workspace${isCurrent ? " active" : ""}${isSwitching ? " switching" : ""}`}
        onClick={() => onSwitch(workspace)}
        disabled={isCurrent || isSwitching}
        aria-current={isCurrent ? "true" : undefined}
      >
        <span className="sb-workspace-icon" aria-hidden="true">{workspace.name.trim().charAt(0).toUpperCase() || "W"}</span>
        <span className="sb-workspace-name">{workspace.name}</span>
        {workspaceMark(isSwitching, isCurrent)}
      </Button>
    );
  });
}
