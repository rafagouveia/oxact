import { novaVersao } from "./actions";

export function NovaVersao() {
  return (
    <button id="nova-versao" type="button" onClick={() => novaVersao({})}>
      Nova versão do shell
    </button>
  );
}
