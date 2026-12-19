export default async function Foto({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <h1 id="foto-cheia">Foto {id} (página cheia)</h1>;
}
