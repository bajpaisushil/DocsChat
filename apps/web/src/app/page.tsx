import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { Landing } from "@/components/landing/landing";

export default async function HomePage() {
  // Signed-in visitors go straight to their chats. (A stale cookie just bounces through
  // the client-side guard on /chat back to /login.)
  const jar = await cookies();
  if (jar.has("dc_session")) redirect("/chat");
  return <Landing />;
}
