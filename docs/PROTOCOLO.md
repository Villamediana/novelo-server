# Protocolo (o que o app fala com o servidor)

O app monta o pedido inteiro (instruções, o que a pessoa disse, a foto ou o som) no formato de
*chat completions* da OpenAI, **sem modelo**. O servidor confere quem pede, põe na fila, escolhe o
modelo, chama e devolve o texto. Nada do conteúdo é gravado.

Base: `https://<servidor>` · tudo JSON · UTF-8. Atrás do proxy (Cloudflare), o que chegar por `http://` puro é
recusado com `403 https_required` (`REQUIRE_HTTPS=0` desliga).

`GET /health` → `{ "ok": true, "time": …, "paused": 0, "ready": { "hear": true, "see": true, "think": true } }`:
`ready` diz só se cada pedido tem um modelo que pode responder agora (ligado, com API ligada e chave).
É o que conferir antes de publicar uma versão do app que depende do servidor.

## 1. Registrar o aparelho (uma vez por instalação)

1. O app cria um par de chaves **EC P-256** no AndroidKeyStore (`PURPOSE_SIGN`, `SHA256withECDSA`),
   de preferência com `setAttestationChallenge(<desafio>)`.
2. `POST /v1/devices/challenge` → `{ "challenge": "<base64url>", "expires_in": 300 }`
   O desafio do atestado são os **bytes** desse base64url (40 bytes).
3. `POST /v1/devices`

```json
{
  "challenge": "<o mesmo texto>",
  "public_key": "<SPKI DER da chave pública, base64>",
  "proof": "<SHA256withECDSA de \"novelo-device-v1\\n<challenge>\", DER, base64>",
  "attestation": ["<certificado folha, DER base64>", "<intermediário>", "…", "<raiz>"],
  "app": { "version": "1.73.0", "package": "com.villamediana.novelo" },
  "install": "<o aparelho: o mesmo quando o app é reinstalado; 16 a 64 de [A-Za-z0-9_-]>"
}
```

→ `{ "device": "<24 caracteres>", "verified": true, "plan": { "kind": "plus", "active": true } }`

`install` é o que faz o teste não recomeçar numa reinstalação (o app manda um hash do
`ANDROID_ID`). O plano e os limites do dia ficam presos a ele, não à chave. Cada aparelho tem uma
chave só: registrar de novo (chave nova) aposenta a anterior.

`attestation` é a cadeia de `KeyStore.getCertificateChain(alias)`. O servidor confere: cadeia até a
raiz do Google, revogação, chave no hardware (TEE/StrongBox), desafio, pacote e certificado que
assina o app. Modo do servidor (painel › Segurança): **observar** registra mesmo sem atestado
válido; **exigir** devolve `403 attestation`.

Registrar de novo com a mesma chave é inofensivo (mesmo `device`).

## 2. Pedir

`POST /v1/ask/<pedido>` com `<pedido>` = `hear` (ouvir), `see` (ver) ou `think` (pensar).

| Cabeçalho | Valor |
|---|---|
| `X-Novelo-Device` | o `device` do registro |
| `X-Novelo-Time` | relógio do aparelho, em ms (tolerância: 5 min) |
| `X-Novelo-Request` | um id novo por pedido (UUID). **Na retentativa do mesmo pedido, o mesmo id** |
| `X-Novelo-Signature` | `SHA256withECDSA` (DER, base64) do texto abaixo |
| `X-Novelo-App` | versão do app (opcional) |
| `X-Novelo-Not` | opcional: `route` de respostas que não serviram (ver 4) |

Texto assinado (linhas separadas por `\n`, sem `\n` no fim):

```
v1
POST
/v1/ask/think
<X-Novelo-Time>
<X-Novelo-Request>
<sha256 do corpo, hex minúsculo>
```

Corpo: `messages` e, se quiser, `response_format`, `reasoning_effort` (ou `reasoning.effort`),
`temperature`, `top_p`, `seed`, `stop`, `max_tokens`; no `hear`, `prompt` (até 200 caracteres: o que pode
ser dito, ex. `"Novelo."`, que vai pro modelo de transcrição como dica). O resto é descartado (`model`, `tools`,
`plugins`, `stream`…). Cada pedido aceita só o seu tipo de conteúdo:

```jsonc
// think: só texto
{ "messages": [ { "role": "system", "content": "…" }, { "role": "user", "content": "…" } ],
  "response_format": { "type": "json_object" }, "reasoning_effort": "low" }

// see: texto + imagem dentro do pedido (JPEG, PNG ou WebP em data:)
{ "messages": [ { "role": "system", "content": "…" },
  { "role": "user", "content": [ { "type": "text", "text": "…" },
    { "type": "image_url", "image_url": { "url": "data:image/jpeg;base64,…", "detail": "low" } } ] } ] }

// hear: texto + som (wav, mp3, m4a, aac, ogg, flac ou webm, em base64)
{ "messages": [ { "role": "system", "content": "Transcreva…" },
  { "role": "user", "content": [ { "type": "input_audio", "input_audio": { "data": "…", "format": "wav" } } ] } ] }
```

Resposta boa (`200`):

```json
{ "id": "<X-Novelo-Request>",
  "choices": [ { "index": 0, "message": { "role": "assistant", "content": "…" }, "finish_reason": "stop" } ],
  "novelo": { "route": "r3", "free": false } }
```

## 3. Espera, fila e retentativa

- O servidor **segura o pedido** enquanto os modelos estão ocupados (429, erro, lotado), troca de
  modelo e tenta de novo, até a espera máxima do pedido (padrão 150 s).
- Passando de 10 s sem resposta, ele começa a responder `200` e manda **um espaço a cada 10 s**
  (JSON ignora espaço no começo) pra nenhum proxy derrubar a conexão. Então:
  **o resultado é sempre o JSON do corpo; se tiver `error`, falhou, mesmo com status 200.**
- No app: *read timeout* ≥ 30 s e *call timeout* ≥ 180 s.
- Caiu a conexão? Mande de novo **com o mesmo `X-Novelo-Request`** (e assinatura nova, com a hora
  nova): se o pedido ainda está andando, você entra nele; se já terminou (até 10 min), recebe a
  mesma resposta. Não é cobrado nem contado duas vezes.

## 4. Resposta que não serviu

Se o app não conseguir usar a resposta (não é o plano esperado), pede de novo com um
`X-Novelo-Request` **novo** e `X-Novelo-Not: <novelo.route>` (vários separados por vírgula). O
servidor pula aquele modelo nesse pedido e conta a resposta ruim na telemetria.

## 5. Erros

Sempre `{ "error": { "code": "…", "message": "…", "retry_after": <s>? } }`.

| Status | `code` | O app faz |
|---|---|---|
| 401 | `unknown_device` | registra de novo (passo 1) e repete |
| 401 | `bad_signature` | bug de assinatura; não repetir às cegas |
| 401 | `stale_time` | vem `now` (ms do servidor): corrige a diferença de relógio e repete |
| 402 | `plan` | teste acabou: segue com a inteligência própria |
| 403 | `blocked` | para; aparelho bloqueado |
| 403 | `attestation` | (no registro) aparelho não verificado |
| 404 | `not_found` | pedido desconhecido |
| 413 | `too_large` | corta o pedido (som em pedaços menores, foto menor) |
| 422 | `bad_request` / `refused` | não repetir igual |
| 429 | `rate_limited` | espera `retry_after` |
| 429 | `quota` | limite do dia do aparelho; `retry_after` até a virada |
| 503 | `busy` | guarda e manda depois (`retry_after`), mesmo id |
| 503 | `budget` / `paused` / `not_configured` | guarda e manda depois |

Pedido sem resposta **não conta** no limite do dia.

## 6. Plano (teste e Novelo+)

**Quem diz o plano é o servidor.** O app nunca afirma o que tem; ele pergunta. Nada que o app
mande muda o plano.

`GET /v1/me` (assinado como um pedido, com o sha256 do corpo vazio) →

```json
{ "plan": { "kind": "trial", "active": true, "trial_ends": 1795000000000 }, "now": 1794700000000 }
```

- `kind`: `plus` (Novelo+), `trial` (teste, com `trial_ends`) ou `ended`.
- `active`: a inteligência do Novelo atende este aparelho.
- Teste acabou e não é Novelo+ → todo `/v1/ask/*` devolve **`402 plan`** (com o `plan` dentro do
  erro) e o app segue com a inteligência própria: no celular ou API.
- Hoje todo aparelho novo entra como Novelo+ (painel › Custos e limites › Planos). Quando houver
  compra na loja, o app manda o comprovante e o servidor confere com a loja antes de marcar.

## 7. O que o servidor guarda

De cada pedido: hora, aparelho (código), pedido, modelo, se respondeu, tentativas, tempos, tokens,
custo e tamanhos. **Nunca** o texto, a foto, o som ou a resposta. Do aparelho: a chave pública,
versão do app, resultado da verificação, primeira e última vez, o plano e o identificador do
aparelho (um hash). O endereço IP não é gravado.

Prazos: o que é ligado a um aparelho (cada pedido, a contagem de cada dia) some depois dos dias
configurados no painel (padrão 30); ficam só totais por hora, sem aparelho. O registro de um
aparelho é apagado no painel (Aparelhos › Apagar) quando a pessoa pede; o app mostra o código do
aparelho em Ajustes, embaixo da versão, pra ela informar.

## 8. Ao vivo (comando de voz, GPT-Live)

O celular ouve a palavra "Novelo" sozinho (nada sai dele antes disso). Ouviu, abre uma conversa com o
GPT-Live **pelo servidor**: a chave fica aqui, cada segundo é contado e custeado pelo preço por minuto do
modelo (painel › Inteligência › Ao vivo), e o servidor encerra o que passa do limite. O GPT-Live cuida da
voz (diz "Oi", ouve, sabe quando ela terminou) e **delega** o pedido ao app, que faz pelo caminho normal
(`/v1/ask/think`) e devolve o resultado pra ele dizer.

`GET /v1/live` com `Upgrade: websocket`, assinado como um pedido sem corpo (o texto assinado tem `GET`,
`/v1/live` e o sha256 de nada). Recusa antes de abrir é uma resposta HTTP comum, com o JSON de erro de
sempre (`401 unknown_device`/`stale_time`, `402 plan`, `429 quota`/`rate_limited`, `503 busy`/`budget`/
`paused`/`not_configured`, `404` com ao vivo desligado).

Aberto: o áudio vai em **frames binários** (PCM16 mono, little-endian, sem base64, nos dois sentidos); o
resto em JSON.

| Quem | Mensagem | O quê |
|---|---|---|
| celular | `{"type":"start","instructions":"…","voice":"marin","rate":16000}` | a primeira; instruções de 1 a 8000 caracteres; 16000 ou 24000 Hz |
| servidor | `{"type":"novelo.ready","session":"…","max_s":150}` | o GPT-Live atendeu; a partir daqui o celular manda o microfone sem parar |
| celular | binário | o microfone (até 1 s por frame) |
| servidor | binário | a voz dele |
| servidor | `session.input_transcript.delta`, `session.output_transcript.delta`, `session.delegation.created`, `session.*.appended`, `session.usage.updated`, `error` | do GPT-Live, sem o registro da sessão |
| celular | `session.commentary.append` / `session.thinking.append` / `session.instructions.append` `{delegation_id, content}` | o resultado de uma delegação (o que ele deve dizer), contexto quieto, ou uma instrução (o "Oi") |
| celular | `session.input_audio.mute` / `unmute`, `session.close` | |
| servidor | `{"type":"novelo.ending","reason":"max"\|"idle"\|"replaced"\|"stopping"}` | o servidor está encerrando |
| servidor | `{"type":"session.closed","reason":"…","usage":{"seconds":12.5}}` | fim, com os segundos cobrados |
| servidor | `{"type":"novelo.error","code":"…","message":"…"}` | não deu pra abrir o GPT-Live |

O que o servidor garante:

- O modelo é o da rota (o celular não escolhe); a delegação é sempre do cliente (o app faz o trabalho).
- Uma conversa por aparelho: outra do mesmo aparelho encerra a anterior (`replaced`).
- Duração máxima = "Duração máxima de uma conversa" do pedido Ao vivo (`wait_s`, padrão 150 s); celular
  calado no socket por 15 s encerra (`idle`).
- Conta como os outros pedidos: conversas por minuto e por dia por aparelho, o teto em dólar do aparelho e
  o geral. Uma conversa que não chegou a abrir não conta.
- O custo é `segundos / 60 × preço por minuto`, com os segundos do próprio GPT-Live (`session.closed`); se a
  conexão cair sem eles, o tempo aberto. Vai pra telemetria (pedido `live`, `total_ms` = duração) e pro
  painel: Início (o bloco Ao vivo, em conversas) e Mais números (minutos, custo, duração média).
