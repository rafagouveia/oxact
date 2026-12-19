import { redirect } from "@oxact/client";

export function loader(): never {
  redirect("/tabela");
}
