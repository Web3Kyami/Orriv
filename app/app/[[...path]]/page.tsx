import { redirect, notFound } from "next/navigation";
export default function ProtectedPage() {
  if (process.env.NODE_ENV === "production") notFound();
  redirect("/connect");
}
