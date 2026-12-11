import { NextResponse } from "next/server";
import { authConfig } from "../../../../../auth";

export const dynamic = "force-dynamic";

export function GET(): Response {
  return NextResponse.redirect(new URL("/account#linked-accounts", authConfig(process.env).baseURL), 303);
}
