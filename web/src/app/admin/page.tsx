import { Navbar } from "@/components/navbar";
import { getSession } from "@/lib/session";
import { getCurrentAdminRole } from "@/lib/admin-auth";
import { redirect } from "next/navigation";
import { AdminTabs } from "./admin-tabs";

export default async function AdminPage() {
  const session = await getSession();
  // The role as it is now, not the one the cookie was issued with.
  const role = session.isLoggedIn && session.accountId
    ? await getCurrentAdminRole(session.accountId).catch(() => null)
    : null;

  if (!role) {
    redirect("/");
  }

  return (
    <>
      <Navbar accountName={session.accountName} isAdmin />
      <div className="mx-auto max-w-7xl px-4 py-10 sm:px-6 lg:px-8">
        <h1 className="font-display text-2xl font-semibold tracking-wide text-parchment-200">
          Admin Panel
        </h1>
        <p className="mt-1 mb-6 text-sm text-parchment-400">
          Manage platform accounts, roles, server registrations, and federation
        </p>
        <AdminTabs adminRole={role} />
      </div>
    </>
  );
}
