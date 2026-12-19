// stream para o React (ADR-0011). Só as APIs de pré-render para stream do
// Node usam Readable; o oxact não as usa.

export class Readable {
  constructor() {
    throw new Error("stream.Readable não existe no runtime do oxact");
  }
}
export default { Readable };
