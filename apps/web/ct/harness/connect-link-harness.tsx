/**
 * A bot's link to one connection as the router opens it: the real page on
 * its real path, next to a login page that only shows where it returns to.
 */

import { useState } from "react";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
  useSearch,
} from "@tanstack/react-router";
import ConnectConnectionRoute from "@/routes/connect/connection";

function Login() {
  const { next } = useSearch({ strict: false }) as { next?: string };
  return <p>{next}</p>;
}

const rootRoute = createRootRoute();
const routeTree = rootRoute.addChildren([
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/connect-app/$org/$connectionId",
    component: ConnectConnectionRoute,
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/login",
    component: Login,
  }),
]);

export function ConnectLinkHarness({ href }: { href: string }) {
  const [router] = useState(() =>
    createRouter({
      routeTree,
      history: createMemoryHistory({ initialEntries: [href] }),
    }),
  );
  return <RouterProvider router={router} />;
}
