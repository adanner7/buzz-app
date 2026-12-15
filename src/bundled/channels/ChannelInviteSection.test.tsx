// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import type {
  CommunityMembership,
  MembershipSnapshot,
} from "../moderation/membership";
import { ChannelInviteSection } from "./ChannelInviteSection";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function membership(role: "owner" | "admin" | "member") {
  const snapshot: MembershipSnapshot = {
    status: "ready",
    members: [],
    role,
    refreshing: false,
  };
  return {
    snapshot: () => snapshot,
    subscribe: () => () => {},
    ensure: () => () => {},
  } as unknown as CommunityMembership;
}

function broker() {
  const minted: unknown[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const route = String(url).split("/").at(-1);
      if (route === "register") return new Response(null, { status: 204 });
      if (route !== "invite") return Response.json({}, { status: 404 });
      minted.push(JSON.parse(String(init?.body)));
      return Response.json({
        code: `code${minted.length}`,
        url: `https://primary.example/invite/${minted.length}`,
        expires_at: 1700003600,
        max_uses: 1,
        uses_remaining: 1,
      });
    }),
  );
  return minted;
}

it("lets a community admin create an invite link only when asked", async () => {
  const user = userEvent.setup();
  const minted = broker();
  render(
    <ChannelInviteSection
      membership={membership("admin")}
      community="https://primary.example"
      communityName="Example"
    />,
  );
  expect(
    screen.getByText("Anyone with this link can join Example."),
  ).toBeVisible();
  // Opening Share access creates no link: every mint is a real invite.
  expect(minted).toEqual([]);
  await user.click(screen.getByRole("combobox", { name: "Max uses" }));
  await user.click(await screen.findByRole("option", { name: "1 use" }));
  await user.click(screen.getByRole("button", { name: "Create link" }));
  expect(
    await screen.findByDisplayValue("https://primary.example/invite/1"),
  ).toBeVisible();
  expect(minted).toEqual([{ ttl_secs: 30 * 24 * 60 * 60, max_uses: 1 }]);
  const copy = screen.getByRole("button", { name: "Copy invite link" });
  await user.click(copy);
  await waitFor(() => expect(copy).toHaveTextContent("Copied"));
  // A new link starts uncopied, even while the last copy's check would show.
  await user.click(screen.getByRole("combobox", { name: "Max uses" }));
  await user.click(await screen.findByRole("option", { name: "5 uses" }));
  await user.click(screen.getByRole("button", { name: "Create link" }));
  expect(
    await screen.findByDisplayValue("https://primary.example/invite/2"),
  ).toBeVisible();
  expect(
    screen.getByRole("button", { name: "Copy invite link" }),
  ).toHaveTextContent("Copy link");
});

it("shows nothing to a community member who can't invite", () => {
  const { container } = render(
    <ChannelInviteSection
      membership={membership("member")}
      community="https://primary.example"
      communityName="Example"
    />,
  );
  expect(container).toBeEmptyDOMElement();
});
