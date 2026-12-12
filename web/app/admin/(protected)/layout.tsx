import { Suspense } from "react";
import { notFound, redirect } from "next/navigation";
import { connection } from "next/server";
import { auth } from "@/auth";
import { isAllowedAdminEmail } from "@/lib/adminAuth";
import { PORTAL_ORIGIN, requiresAdminPortal } from "@/lib/adminPortal";
import { assertSyntheticTestUser } from "@/lib/runtimeSafety";


async function ProtectedAdminRequest({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  await connection();
  let allowTestBypass = false;
  if (process.env.NUTSNEWS_ADMIN_TEST_AUTH_BYPASS === "true") {
    try {
      assertSyntheticTestUser(process.env.NUTSNEWS_TEST_USER_NAMESPACE ?? "");
      allowTestBypass = true;
    } catch {
      allowTestBypass = false;
    }
  }

  if (allowTestBypass) {
    return <>{children}</>;
  }

  const session = await auth();
  const email = session?.user?.email;

  if (requiresAdminPortal() && !isAllowedAdminEmail(email)) notFound();

  if (!email) {
    redirect("/admin/login");
  }

  if (!isAllowedAdminEmail(email)) {
    redirect("/admin/access-denied");
  }

  return (
    <>
      {requiresAdminPortal() && (
        <nav aria-label="Operations portal" className="bg-neutral-950 px-6 py-3 text-sm text-amber-100">
          <a href={PORTAL_ORIGIN} className="underline underline-offset-4">Observability home</a>
        </nav>
      )}
      {children}
    </>
  );
}

export default function ProtectedAdminLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <Suspense fallback={null}>
      <ProtectedAdminRequest>{children}</ProtectedAdminRequest>
    </Suspense>
  );
}
