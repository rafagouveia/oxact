import { useId } from "react";

/** Campo com `useId`: o id do servidor precisa bater com o da hidratação. */
export function NameField() {
  const id = useId();
  return (
    <p>
      <label htmlFor={id}>Seu nome </label>
      <input id={id} data-testid="name-field" />
    </p>
  );
}
