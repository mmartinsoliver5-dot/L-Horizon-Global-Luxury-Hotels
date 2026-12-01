## L'Horizon Global Luxury Hotels — Portfólio Hoteleiro Interativo

Modelo de site institucional e portfólio digital voltado para hotéis independentes e propriedades de alto padrão. O projeto apresenta uma coleção global com destinos no Brasil, Maldivas, Emirados Árabes, Grécia, Turquia, França e Reino Unido, além de hospedagem, experiências, gastronomia, spa e reservas.

## ✨ Principais Recursos

* **Design editorial responsivo:** Identidade visual em azul-marinho, dourado champanhe e marfim, com adaptação para telas móveis.
  * Animações **Scroll Reveal** acionadas conforme o usuário rola a página.
  * Navegação móvel com menu expansível.
* **Coleções de hospedagem:** Filtros por *Grand Luxury*, *Collection* e *Resort & Spa*.
* **Galeria de destinos:** Ao clicar na foto de um destino, abre um carrossel automático com navegação manual.
* **Galeria de hospedagem:** O botão “Conhecer hotel” abre fotos de quartos, áreas comuns e destino em carrossel.
* **Guias de destino:** “Explorar destino” mostra pontos turísticos e um atalho para solicitar reserva.
* **Referências visuais:** Fotos locais de São Paulo, Paris e Londres, além de imagens de interiores e serviços de hotel de luxo.
* **Cotações internacionais:** Conversão visual de diárias entre BRL, USD, EUR, GBP, JPY e outras moedas.
* **Calculadora de Reservas (Modal):** Simulação com categorias de acomodação, número de hóspedes, datas e geração de protocolo.
* **Concierge virtual:** Assistente interativo com respostas para destinos, praias, spa, famílias e eventos.
* **Experiências completas:** Informações sobre bem-estar, gastronomia, celebrações e padrão internacional de atendimento.
* **Contas de hóspedes:** Cadastro e login com senha derivada por scrypt, sessão em cookie HttpOnly e proteção contra tentativas repetidas. Nome e e-mail são criptografados no SQLite; a senha original nunca é armazenada.

## 🛠️ Tecnologias Utilizadas

* **HTML5:** Estrutura semântica em arquivo único para fácil portabilidade e apresentação.
* **CSS3:** Layout responsivo com CSS customizado, grid flexível e paleta em azul-marinho (`#0F172A`), dourado champanhe (`#C5A059`) e marfim (`#FAF8F5`).
* **JavaScript (Vanilla):** Filtros por categoria, modais, *Intersection Observer* para animações de rolagem, cálculo de tarifas e respostas do concierge.

## Pagamentos e execução local

O fluxo de cobrança usa um servidor Node.js e a API oficial do Asaas. As chaves ficam somente no servidor, em `.env`; nunca as coloque no HTML ou no JavaScript do navegador.

1. Use Node.js 20 ou superior e copie `.env.example` para `.env`.
2. Deixe `ASAAS_ENV=sandbox` e configure a chave de API de testes em `ASAAS_API_KEY`.
3. Configure `ACCOUNT_ENCRYPTION_KEY` com uma chave aleatória de 32 bytes em hexadecimal (por exemplo, gerada com `openssl rand -hex 32`). Mantenha-a fora do controle de versão e dos backups do banco; sem ela, os dados de conta existentes não poderão ser descriptografados.
4. Execute `npm start` e abra `http://localhost:3000`.
5. Execute `npm test` para validar contas, CPF/CNPJ, cotações e os fluxos de Pix, crédito e boleto com respostas controladas de teste.

O cadastro guarda somente nome, e-mail criptografado e hash de senha com salt individual. E-mail é localizado por HMAC; senhas usam scrypt. Sessões aleatórias têm validade de sete dias, são mantidas no servidor e enviadas em cookie `HttpOnly`, `SameSite=Strict` (e `Secure` em produção). O SQLite e a chave local de desenvolvimento ficam na pasta ignorada `data/`, com permissões restritas. Em produção, configure a chave de criptografia por um gerenciador de segredos, use HTTPS e um volume persistente com backups protegidos. Não armazenamos senha em texto claro, cartão, CVV, CPF, data de nascimento nem documentos no perfil da conta. A autenticação não substitui controles de privacidade, retenção, recuperação de senha, verificação de e-mail ou revisão de segurança exigidos antes de produção.

O servidor calcula o preço em reais (BRL), valida os dados, cadastra o cliente no Asaas e só então solicita a cobrança. Para crédito, os campos do cartão ficam no modal; o navegador envia os dados ao servidor, que os encaminha imediatamente à API do Asaas por HTTPS. O servidor não grava número do cartão, validade ou CVV e não os escreve em logs; o navegador limpa esses campos após cada tentativa. O formulário exige cotação atual e confirmação explícita antes de enviar a cobrança. A chamada de cartão usa timeout de 60 segundos, conforme recomendação do Asaas; se a resposta for inconclusiva, confira a cobrança no painel Asaas antes de tentar novamente. O status apresentado vem da resposta do Asaas e não substitui a confirmação de pagamento por webhook.

Esta modalidade de checkout próprio faz o servidor processar dados de cartão, ainda que apenas em memória, e portanto exige avaliação e cumprimento das obrigações PCI DSS aplicáveis antes de produção. Criptografia HTTPS e ausência de armazenamento, sozinhas, não certificam conformidade PCI. Em produção, configure `NODE_ENV=production`, `APP_BASE_URL` com URL HTTPS, uma chave Asaas de produção protegida e publique atrás de um proxy TLS confiável. Se houver proxy, preencha `TRUSTED_PROXY_IPS` com os IPs exatos dos proxies confiáveis para que o servidor encaminhe ao Asaas o IP real do cliente; não confie em cabeçalhos encaminhados por proxies não confiáveis. O Asaas não oferece débito neste fluxo, então essa opção informa que está indisponível. Pix e boleto mantêm seus fluxos próprios. Spa, eventos e experiências exclusivas continuam sem cobrança online até que seus preços sejam definidos.

Antes de liberar hospedagens como pagas, implemente e valide webhooks Asaas e persistência protegida do estado da reserva. Uma resposta de criação da cobrança, por si só, não deve ser tratada como confirmação final de pagamento.

## 📂 Estrutura do Projeto no VS Code

```text
📁 projeto-hotel-portfolio/
├── 📁 public/
│   ├── 📁 assets/  # Imagens do site e atrações
│   └── 📄 index.html
├── 📁 src/
│   └── 📄 server.js
├── 📁 test/
│   └── 📄 server.test.js
├── 📁 data/       # Banco e chave locais (ignorados pelo Git)
├── 📄 .env.example
├── 📄 package.json
└── 📄 README.md
