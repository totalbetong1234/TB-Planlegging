# TB Planlegging – Trimble Connect extension

Fremdrift i modellen for Total Betong. Panelet leser prosjektets egne egenskapssett (f.eks. «Fremdrift» med Konstruksjons del, Milepels dato, Planlagt støpt og Støpe dato) og lar deg filtrere, fargelegge og endre dem.

## Installasjon
I prosjektet: **Innstillinger** → **Extensions** → **+ Add Custom**, og lim inn
`https://totalbetong1234.github.io/TB-Planlegging/manifest.json`

Panelet virker i alle prosjekter. Egenskapssettene finnes automatisk ut fra objektene i modellen.

## Funksjoner
- **Periode** (øverst):
  1. Velg hvilken dato som gjelder: Støpe dato, Planlagt støpt eller Milepels dato.
  2. Fyll inn Fra og Til.

  Modellen viser da bare objektene i perioden, med antall og m³. Hurtigknapper: Denne uken, Neste uke, Neste 4 uker og Vis alt.
- **Filter** på alle egne egenskaper:
  - Tekstverdier filtreres med knapper. «(tom)» = mangler verdi.
  - Datoer filtreres med fra–til og «Har dato / Mangler dato».
  - I tillegg kan du søke i navn og type.
  - Treffene kan velges, isoleres eller lagres som CSV.
- **Fargelegg** filtertreffene:
  - **Etter status:**
    - Støpt (grønn): Støpe dato er passert.
    - Planlagt (rød): Støpe dato eller Planlagt støpt ligger fram i tid.
    - Gjenstår (blå): ingen av delene.
  - **Etter Konstruksjons del:** hver del får sin egen farge.
- **Endre valgte objekter:**
  1. Velg objekter i modellen, eller trykk «Velg» under Filter eller på en uke.
  2. Velg egenskap og ny verdi.
  3. Trykk «Lagre på valgte» og bekreft.

  Endringen lagres i Trimble Connect og blir synlig for alle i prosjektet. Andre egenskaper i samme sett beholdes.
- **Ukeoversikt:** antall og m³ per uke for valgt dato (standard Planlagt støpt), med fordeling på status. Klikk en uke for å velge objektene.

## Hurtigminne
Modell, GUID og egenskapssett lagres i nettleseren.
- **Oppdater verdier** henter nyeste verdier fra Trimble.
- **Les modellen på nytt** leser alt på nytt.

## Data
All behandling skjer i nettleseren med din Trimble-innlogging, via Trimble Connect Workspace API og Property Set-tjenesten (pset-api). Ingen data sendes til andre servere.

## Versjoner
- v1.2.0 – lagrer et øyeblikksbilde (fremdrift + m³) i nettleseren etter hver lesing/lagring, som TB Dashbord (egen fane i prosjektmenyen) viser.
- v1.3.0 – tar med sett opprettet av TB Oppsett (f.eks. tomme «temp-TB Planlegging» med Planlagt start/slutt). Tomme datofelt bruker samme datoformat som Støpe dato. Øyeblikksbildet lagres per prosjekt og har med IFC-klasse, RefCompClass, type og materiale, så dashbordet kan vise m³ per konstruksjonstype og PK-kode. Modellen leses på nytt én gang etter oppdateringen. Feltet «Avregning» og «Produksjonskode» gjenkjennes for dashbordet, og visningsnavn hentes fra Trimbles språkfelt (i18n).
- v1.1.0 – ny Periode-rubrikk øverst (fra–til, valgfri dato, viser bare perioden i modellen). Datofilter per felt er flyttet under «Flere filter». Ukeoversikten viser «Uke 1 (2027)».
- v1.0.0 – første versjon: filter, fargelegging, endring av valgte objekter og ukeoversikt.
