# Carretel paramétrico de amostra

Gerador local de carretel reutilizável para rolos de filamento que vêm sem carretel. Foi inspirado no gerador do ParaMaker, mas o código é próprio e roda inteiro no navegador, sem internet.

## Como abrir

Dê dois cliques em `iniciar.bat`. Ele sobe um servidor em `http://localhost:8765` usando o Python e abre o navegador.

A página precisa de servidor porque o motor geométrico (manifold-3d) é WebAssembly e não carrega via `file://`.

## Como funciona o encaixe universal

- **A**: lateral com um tubo macho rosqueado longo.
- **B**: lateral com uma bucha fêmea curta. A rosca atravessa a lateral.
- **C** (opcional): contraporca serrilhada.

Há dois tipos de encaixe (campo "Encaixe"):

**Rosca no núcleo (padrão).** A crista da rosca do macho tem o diâmetro do núcleo, então o rolo apoia na rosca em toda a largura e as espiras de dentro não caem num vão. A bucha de B fica do lado de fora da lateral; B monta com a face da mesa virada para o rolo.

- O tubo é uma casca fina (parede de 1,6 mm sob a raiz da rosca). A lateral de A mantém o furo do eixo.
- Bucha externa = `engajamento mínimo − espessura da lateral` (9,6 mm no padrão). Lateral + bucha dão os 12 mm (4 filetes) engatados.
- Tubo = `largura máx + lateral + bucha` = 92 mm. O carretel tem sempre cerca de 94 mm de comprimento total. Em 30 mm de largura, o tubo sai 50 mm além da bucha.
- A contraporca trava a largura de 30 a 72 mm.
- Use o diâmetro do núcleo 0,5 a 1 mm menor que o furo do rolo, para ele deslizar.

**Bucha interna (mais curto).** É o desenho anterior. A rosca é fina (Ø45 no padrão), dentro do núcleo, e a bucha de B entra no rolo. O carretel fica mais curto (tubo de 63 mm), mas o rolo só apoia no núcleo ao longo da bucha. No resto da largura ele fica sobre a rosca, com uns 5,5 mm de vão.

A rosca é trapezoidal, com flancos a 45° (imprime em pé sem suporte). O passo padrão é 3 mm e a folga radial é configurável. Os filetes são gerados por extrusão torcida da seção transversal, então macho e fêmea têm exatamente o mesmo perfil.

## Recursos

- Medidas: diâmetro externo, largura mínima e máxima, espessura das laterais, aro e furo do eixo.
- Núcleo: tem presets. Se o núcleo for bem maior que a rosca, a bucha vira casca com nervuras para ficar leve.
- Tramas nas laterais: hexagonal, grade de furos, raios ou sólida. Há um setor liso para etiqueta.
- Furos de Ø2,2 para prender a ponta do filamento e fendas de trava na borda.
- Peso estimado por peça, considerando peças maciças. O fatiador costuma dar menos.
- Capacidade de filamento em gramas e metros para a largura escolhida.
- Exporta STL por peça e um 3MF com todas as peças lado a lado.

Com o padrão (Ø100, 30 a 80 mm, rosca no núcleo, PLA), as peças maciças pesam A ≈ 56 g, B ≈ 19 g e C ≈ 9 g, num total de cerca de 85 g. Com a bucha interna o total fica em cerca de 84 g. Ele comporta cerca de 125 g de filamento em 30 mm e 330 g em 80 mm.

## Validação

```
node testes/validar.mjs          # checa sólidos, peso e montagem
node testes/validar.mjs --stl    # também grava STL/3MF em saida/
node testes/validar.mjs padrao=raios diamExterno=120
```

O teste faz o seguinte:
- confere se as peças são sólidos fechados;
- monta A+B virtualmente nas larguras mínima, média e máxima, na resolução de exportação, e exige interferência abaixo de 0,001 mm³ na zona rosqueada;
- com `--varredura`, repete para os presets de núcleo, todas as tramas, qualidade fina, passo 4, outras medidas e o encaixe com bucha interna;
- faz o mesmo com a contraporca;
- roda dois controles: girar B fora de fase e usar folga negativa. Nos dois casos o teste precisa detectar colisão.

## Estrutura

- `src/geometria.js`: parâmetros, cotas derivadas e construção das peças (manifold-3d).
- `src/exportar.js`: STL binário e 3MF.
- `src/worker.js`: gera as peças fora da thread da interface.
- `src/app.js` e `index.html`: interface e visualização (three.js).
- `vendor/`: cópias de three@0.170.0 e manifold-3d@3.0.0, para rodar sem internet.
