import { signOut } from "@/auth";
import { requiresAdminPortal } from "@/lib/adminPortal";
import type { ReactNode } from "react";

export function AdminSignOutForm({
  children,
  className,
  redirectTo = "/",
}: {
  children: ReactNode;
  className?: string;
  redirectTo?: string;
}) {
  if (requiresAdminPortal()) {
    return <form action="/signout" method="post" className={className}>{children}</form>;
  }

  return (
    <form
      className={className}
      action={async () => {
        "use server";
        await signOut({ redirectTo });
      }}
    >
      {children}
    </form>
  );
}
