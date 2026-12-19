# Contribuindo com o Oxact

Use Node 24+, Corepack e o toolchain Rust do projeto. Instale as dependências com `corepack pnpm install --frozen-lockfile`. O [exemplo e os comandos de desenvolvimento](README.md#testes-e-benchmark) ajudam a validar mudanças de ponta a ponta.

Antes de abrir um pull request, rode `cargo fmt --all --check` e os testes das áreas afetadas. Descreva o comportamento esperado, as plataformas testadas e como reproduzir a verificação. Para mudanças de comportamento, inclua um exemplo e atualize a documentação correspondente. Use dados fictícios nos exemplos e logs.

Para questões de segurança, siga a [política de segurança](SECURITY.md).
