"use client";

import { useEffect, useState } from "react";

export default function Relogio() {
  const [agora, setAgora] = useState("");
  useEffect(() => setAgora("relógio pronto"), []);
  return <p id="relogio">{agora}</p>;
}
