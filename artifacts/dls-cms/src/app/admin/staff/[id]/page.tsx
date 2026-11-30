// app/admin/staff/[id]/page.tsx — one staff member's profile, documents and
// credential checklist (Admin only). The checklist is the requirements
// registry evaluated by the same engine the staff list and claim readiness
// use, so what is shown here is what those act on.
import Link from "next/link";
import type { PageProps } from "@/components/async-route";
import { checkAccess } from "@/lib/rbac/access";
import { isApiAuth } from "@/lib/auth/mode";
import { listRequirements } from "@/lib/data/repo-credentialing";
import { StaffDetail } from "@/components/admin/staff/staff-detail";
import { agencyTodayIso } from "@workspace/time";

export default async function StaffDetailPage(props: PageProps) {
  const { denied } = await checkAccess({ feature: "staff.credentials", roles: ["Admin"] });
  if (denied) return denied;
  if (!isApiAuth()) {
    return (
      <div className="space-y-3">
        <Link href="/admin/staff" className="text-sm text-plum hover:underline">← Staff &amp; credentials</Link>
        <p className="text-sm text-muted-foreground">Staff profiles need the API server (real sign-in mode).</p>
      </div>
    );
  }
  const requirements = await listRequirements();
  const id = props.params?.id ?? "";
  return <StaffDetail key={id} id={id} requirements={requirements} today={agencyTodayIso()} />;
}
