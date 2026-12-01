"""Países y tipos de operación (rieles) de «Nuevo banco» (SL-2080).

Lógica pura (sin Qt) para poder testearla, igual que `device_view`. El operador elige el país y,
por cada riel de ese país, graba hasta `RECON_MAX_PAYMENTS` pagos en la misma sesión: cada riel es
un flujo distinto en la app del banco y el adapter necesita varios ejemplos de cada uno.

Los nombres son los que conoce el usuario (los que ve en la app del banco); cada sistema se verificó
contra la fuente oficial del banco central y las fuentes quedaron en la nota de SL-2080 del Brain.
«Mismo banco» es una transferencia interna del banco, no un sistema del banco central; va en todos
los países porque en la app suele ser otro flujo. Fuera a propósito: DOC (Brasil, extinguido en
2024), Yappy (Panamá, es de un solo banco) y la ACH dominicana (no figura en el BCRD).

El código de riel viaja en `recon.capture`. El micro todavía lo valida contra un enum cerrado
(`ExecutionRail`): un código que no conoce hace rechazar el batch ENTERO. Por eso `rail_para_micro`
sólo deja pasar los que el micro acepta; hasta que el micro abra el campo, el resto viaja sin riel.
"""

from __future__ import annotations

import re
import unicodedata
from collections import namedtuple

Riel = namedtuple("Riel", "codigo nombre")
Pais = namedtuple("Pais", "codigo nombre rieles")

PAISES = (
    Pais(
        "VE",
        "Venezuela",
        (
            Riel("PAGO_MOVIL_VE", "Pago Móvil"),
            Riel("TRANSFER_INTRABANK_VE", "Transferencia — mismo banco"),
            Riel("TRANSFER_INTERBANK_VE", "Transferencia — otro banco"),
        ),
    ),
    Pais(
        "CO",
        "Colombia",
        (
            Riel("BREB_KEYS_CO", "Bre-B"),
            Riel("ACH_CO", "Transferencia a otro banco (ACH)"),
            Riel("TRANSFER_INTRABANK_CO", "Transferencia — mismo banco"),
        ),
    ),
    Pais(
        "BR",
        "Brasil",
        (
            Riel("PIX_BR", "Pix"),
            Riel("TED_BR", "TED"),
            Riel("TRANSFER_INTRABANK_BR", "Transferencia — mismo banco"),
        ),
    ),
    Pais(
        "MX",
        "México",
        (
            Riel("SPEI_MX", "SPEI"),
            Riel("TRANSFER_INTRABANK_MX", "Transferencia — mismo banco"),
        ),
    ),
    Pais(
        "AR",
        "Argentina",
        (
            Riel("TRANSFER_AR", "Transferencia inmediata (CBU/CVU/alias)"),
            Riel("TRANSFER_INTRABANK_AR", "Transferencia — mismo banco"),
        ),
    ),
    Pais(
        "CL",
        "Chile",
        (
            Riel("TEF_CL", "Transferencia (TEF)"),
            Riel("TRANSFER_INTRABANK_CL", "Transferencia — mismo banco"),
        ),
    ),
    Pais(
        "PE",
        "Perú",
        (
            Riel("CCE_INMEDIATA_PE", "Transferencia inmediata (CCE)"),
            Riel("TRANSFER_INTRABANK_PE", "Transferencia — mismo banco"),
        ),
    ),
    Pais(
        "EC",
        "Ecuador",
        (
            Riel("PAGO_DIRECTO_EC", "Transferencia inmediata (Pago Directo)"),
            Riel("SPI_EC", "Transferencia interbancaria (SPI)"),
            Riel("TRANSFER_INTRABANK_EC", "Transferencia — mismo banco"),
        ),
    ),
    Pais(
        "BO",
        "Bolivia",
        (
            Riel("QR_BO", "Pago con QR"),
            Riel("ACH_BO", "Transferencia a otro banco (ACH)"),
            Riel("TRANSFER_INTRABANK_BO", "Transferencia — mismo banco"),
        ),
    ),
    Pais(
        "PY",
        "Paraguay",
        (
            Riel("SIPAP_PY", "Transferencia inmediata (SIPAP)"),
            Riel("TRANSFER_INTRABANK_PY", "Transferencia — mismo banco"),
        ),
    ),
    Pais(
        "UY",
        "Uruguay",
        (
            Riel("SPI_UY", "Transferencia instantánea (SPI)"),
            Riel("TRANSFER_INTRABANK_UY", "Transferencia — mismo banco"),
        ),
    ),
    Pais(
        "PA",
        "Panamá",
        (
            Riel("ACH_XPRESS_PA", "ACH Xpress"),
            Riel("ACH_PA", "Transferencia ACH (diferida)"),
            Riel("TRANSFER_INTRABANK_PA", "Transferencia — mismo banco"),
        ),
    ),
    Pais(
        "CR",
        "Costa Rica",
        (
            Riel("SINPE_MOVIL_CR", "SINPE Móvil"),
            Riel("SINPE_CR", "Transferencia SINPE (cuenta IBAN)"),
            Riel("TRANSFER_INTRABANK_CR", "Transferencia — mismo banco"),
        ),
    ),
    Pais(
        "DO",
        "República Dominicana",
        (
            Riel("PAGO_INSTANTE_DO", "Pago al Instante"),
            Riel("TRANSFER_INTRABANK_DO", "Transferencia — mismo banco"),
        ),
    ),
    Pais(
        "GT",
        "Guatemala",
        (
            Riel("TIF_GT", "Transferencia instantánea (TIF)"),
            Riel("ACH_GT", "Transferencia ACH (diferida)"),
            Riel("TRANSFER_INTRABANK_GT", "Transferencia — mismo banco"),
        ),
    ),
)

PAIS_POR_DEFECTO = "VE"

RIELES_DEL_MICRO = frozenset(
    {
        "TRANSFER_AR",
        "BREB_KEYS_CO",
        "PAGO_MOVIL_VE",
        "TRANSFER_LEMON_AR",
        "TRANSFER_INTERBANK_VE",
        "TRANSFER_INTRABANK_VE",
    }
)

SLUG_MAX = 64


def pais(codigo: str) -> Pais | None:
    """El país por su código ISO; None si no está en el catálogo."""
    return next((p for p in PAISES if p.codigo == codigo), None)


def rail_para_micro(codigo: str | None) -> str | None:
    """El código tal cual si el micro lo acepta; None si no (el batch sale sin riel)."""
    if codigo in RIELES_DEL_MICRO:
        return codigo
    return None


def slug_banco(nombre: str, codigo_pais: str) -> str:
    """`Banco Falabella` + `CL` → `banco-falabella-cl`: el operador escribe el nombre a secas y el
    micro sigue recibiendo un slug (indexa la sesión y va en la key de S3). Sin acentos, minúsculas,
    guiones; el país al final para que el mismo nombre en dos países no se pise. Si ya escribió el
    slug completo (`banco-falabella-cl`), no se duplica el sufijo. "" si no queda nada utilizable."""
    plano = unicodedata.normalize("NFKD", nombre or "").encode("ascii", "ignore").decode()
    base = re.sub(r"[^a-z0-9]+", "-", plano.lower()).strip("-")
    if not base:
        return ""
    sufijo = f"-{codigo_pais.lower()}"
    if base.endswith(sufijo):
        base = base[: -len(sufijo)]
    base = base[: SLUG_MAX - len(sufijo)].rstrip("-")
    if base:
        return f"{base}{sufijo}"
    return ""
