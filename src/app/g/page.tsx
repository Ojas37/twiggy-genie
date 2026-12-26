import type { Metadata } from "next";
import GroupGuestApp from "@/components/GroupGuestApp";

export const metadata: Metadata = {
  title: "Group Order — Twiggy Genie",
  robots: { index: false, follow: false },
};

export default function GroupOrderPage() {
  return <GroupGuestApp />;
}
