import { StaffDetailView } from "../../../../components/staff/StaffDetailView";

export default async function StaffMember({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <StaffDetailView id={id} />;
}
