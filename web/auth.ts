import NextAuth from "next-auth";
import Google from "next-auth/providers/google";
import { headers } from "next/headers";
import { isAllowedAdminEmail } from "@/lib/adminAuth";
import { canonicalizeAdminAuthRedirect } from "@/lib/adminAuthOrigin";
import { requiresAdminPortal, verifyAdminPortalRequest } from "@/lib/adminPortal";

const { handlers, auth: nextAuth, signIn, signOut } = NextAuth({
    trustHost: true,
    providers: [Google],
    pages: {
        signIn: "/admin/login",
        error: "/admin/access-denied",
    },
    session: {
        strategy: "jwt",
    },
    callbacks: {
        async redirect({ url }) {
            return canonicalizeAdminAuthRedirect(url);
        },
        async signIn({ user }) {
            if (isAllowedAdminEmail(user.email)) {
                return true;
            }

            return "/admin/access-denied";
        },
    },
});

export { handlers, signIn, signOut };

export async function auth() {
    if (!requiresAdminPortal()) return nextAuth();
    const identity = await verifyAdminPortalRequest(await headers());
    if (!identity || !isAllowedAdminEmail(identity.email)) return null;
    return { user: { email: identity.email }, expires: identity.expires };
}
