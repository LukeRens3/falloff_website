"use client";

import { useEffect, useState } from "react";
import dynamic from "next/dynamic";

const Dashboard = dynamic(() => import("@/components/Dashboard"), { ssr: false });

export default function Page() {
  // /?demo shows simulated data instead of calling the API. Development builds only.
  const [demo, setDemo] = useState<boolean | null>(null);
  useEffect(() => {
    setDemo(
      process.env.NODE_ENV === "development" && new URLSearchParams(window.location.search).has("demo")
    );
  }, []);

  if (demo === null) return null;
  return <Dashboard demo={demo} />;
}
