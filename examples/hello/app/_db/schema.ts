import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const tarefas = sqliteTable("tarefas", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  titulo: text("titulo").notNull(),
  autor: text("autor").notNull(),
  criadaEm: text("criada_em").notNull(),
});

export type Tarefa = typeof tarefas.$inferSelect;
