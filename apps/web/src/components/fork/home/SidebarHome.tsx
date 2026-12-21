import { useLocation, useNavigate } from "@tanstack/react-router";
import { T } from "gt-react";
import { HouseIcon } from "lucide-react";
import {
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebarMobile,
} from "~/components/ui/sidebar";
import { useHomeProject } from "./useHomeProject";

export function SidebarHome() {
  const navigate = useNavigate();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const active = useLocation({ select: (location) => location.pathname === "/home" });
  const { candidates } = useHomeProject();
  // Home reads only Quartermaster, so a machine without a project bound to it has nothing to open.
  if (candidates.length === 0 && !active) return null;
  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <SidebarMenuButton
          isActive={active}
          onClick={() => {
            if (isMobile) setOpenMobile(false);
            if (!active) void navigate({ to: "/home" });
          }}
        >
          <HouseIcon />
          <span>
            <T>Home</T>
          </span>
        </SidebarMenuButton>
      </SidebarMenuItem>
    </SidebarMenu>
  );
}
