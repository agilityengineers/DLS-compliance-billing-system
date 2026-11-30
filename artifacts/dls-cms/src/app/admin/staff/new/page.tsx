// app/admin/staff/new/page.tsx — "Add new staff" (Admin only). Accounts and
// profiles live in the API, so this needs real sign-in.
import Link from "next/link";
import { checkAccess } from "@/lib/rbac/access";
import { isApiAuth } from "@/lib/auth/mode";
import { NewStaffForm } from "@/components/admin/staff/new-staff-form";

export default async function NewStaffPage() {
  const { denied } = await checkAccess({ feature: "staff.credentials", roles: ["Admin"] });
  if (denied) return denied;
  if (!isApiAuth()) {
    return (
      <div className="space-y-3">
        <Link href="/admin/staff" className="text-sm text-plum hover:underline">← Staff &amp; credentials</Link>
        <p className="text-sm text-muted-foreground">Adding staff needs the API server (real sign-in mode).</p>
      </div>
    );
  }
  return <NewStaffForm />;
}
