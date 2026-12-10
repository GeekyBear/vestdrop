//// Vested Reward Campaign — Allocation
////
//// Un protocolo o DAO fondea una campana de recompensas creando una
//// asignacion por beneficiario. Al reclamar, la asignacion no paga al
//// contado: se convierte en un stream de vesting lineal de ContractsLibrary.
//// Lo no reclamado al vencer la campana vuelve al financiador.
////
//// POR QUE UN UTxO POR BENEFICIARIO
//// Una lista de beneficiarios en un unico UTxO genera contencion: todos los
//// claims compiten por el mismo input. Un UTxO por asignacion hace los claims
//// independientes y elimina el problema sin batching. El limite es el costo
//// de fondeo: N UTxOs con su min-ADA. La version que escala usa una Merkle
//// Patricia Forestry para la elegibilidad; dejarlo dicho en el README.
////
//// ADAPTAR ANTES DE COMPILAR:
////   1. `VestingDatum` es un placeholder. Reemplazar por el tipo real de
////      docs/vesting/spec.md e importarlo de la libreria en vez de
////      redeclararlo, para que un cambio de la libreria rompa la compilacion.
////   2. Verificar los paths de stdlib contra la version de Aiken fijada en
////      onchain/aiken.toml.
////   3. Maneja solo lovelace. Para recompensas en token nativo, cambiar
////      `amount: Int` por `Value` y comparar assets.

use aiken/collection/list
use aiken/interval.{Finite}
use cardano/address.{Address, Script}
use cardano/assets.{lovelace_of}
use cardano/transaction.{InlineDatum, Input, Output, OutputReference,
  Transaction}

pub type PosixTime =
  Int

pub type VerificationKeyHash =
  ByteArray

pub type ScriptHash =
  ByteArray

pub type AllocationDatum {
  /// Identificador de la campana. No lo usa la validacion: sirve para que el
  /// frontend agrupe las asignaciones de una misma campana.
  campaign_id: ByteArray,
  /// Quien fondeo la campana y recupera lo no reclamado.
  funder: VerificationKeyHash,
  /// Quien puede reclamar esta asignacion.
  beneficiary: VerificationKeyHash,
  /// Lovelace de la recompensa.
  amount: Int,
  /// Duracion del stream de vesting, en milisegundos.
  vesting_duration: Int,
  /// Pasada esta fecha la asignacion ya no se puede reclamar y el financiador
  /// la recupera.
  claim_deadline: PosixTime,
}

pub type AllocationRedeemer {
  /// El beneficiario convierte su asignacion en un stream de vesting.
  Claim
  /// El financiador recupera una asignacion vencida.
  Reclaim
}

/// PLACEHOLDER: reemplazar por el datum real del vesting lineal.
pub type VestingDatum {
  beneficiary: VerificationKeyHash,
  start: PosixTime,
  duration: Int,
  total: Int,
}

// ---------------------------------------------------------------- helpers --

fn signed_by(self: Transaction, key: VerificationKeyHash) -> Bool {
  list.has(self.extra_signatories, key)
}

/// Cota inferior finita del rango de validez. Se usa para "ya paso X".
fn lower_bound(self: Transaction) -> Option<PosixTime> {
  when self.validity_range.lower_bound.bound_type is {
    Finite(t) -> Some(t)
    _ -> None
  }
}

/// Cota superior finita del rango de validez. Se usa para "todavia no paso X"
/// y para acotar cuanto puede mentir el autor de la tx sobre el tiempo.
fn upper_bound(self: Transaction) -> Option<PosixTime> {
  when self.validity_range.upper_bound.bound_type is {
    Finite(t) -> Some(t)
    _ -> None
  }
}

fn own_input(self: Transaction, own_ref: OutputReference) -> Output {
  expect Some(i) =
    list.find(self.inputs, fn(i: Input) { i.output_reference == own_ref })
  i.output
}

fn inputs_at(self: Transaction, addr: Address) -> Int {
  list.count(self.inputs, fn(i: Input) { i.output.address == addr })
}

fn outputs_to_script(self: Transaction, hash: ScriptHash) -> List<Output> {
  list.filter(
    self.outputs,
    fn(o: Output) { o.address.payment_credential == Script(hash) },
  )
}

// -------------------------------------------------------------- validator --

validator reward_allocation(vesting_script: ScriptHash) {
  spend(
    datum: Option<AllocationDatum>,
    redeemer: AllocationRedeemer,
    own_ref: OutputReference,
    self: Transaction,
  ) {
    expect Some(d) = datum
    when redeemer is {
      Claim -> claim(d, vesting_script, own_ref, self)
      Reclaim -> reclaim(d, self)
    }
  }

  else(_) {
    fail
  }
}

// ------------------------------------------------------------------ claim --

fn claim(
  d: AllocationDatum,
  vesting_script: ScriptHash,
  own_ref: OutputReference,
  self: Transaction,
) -> Bool {
  let allocation = own_input(self, own_ref)

  // 1. Autorizacion.
  //    Variante: quitar esta firma hace el claim permissionless (cualquiera
  //    puede activar el stream, que igual solo paga al beneficiario). Queda
  //    bien en el pitch, pero dejalo para el final.
  expect signed_by(self, d.beneficiary)

  // 2. Anti double satisfaction. Critico aca: sin esto, alguien consume dos
  //    asignaciones y las satisface con un unico output de vesting.
  expect inputs_at(self, allocation.address) == 1

  // 3. Rango de validez acotado por ambos lados.
  expect Some(lo) = lower_bound(self)
  expect Some(hi) = upper_bound(self)

  // 4. La campana no vencio. "Todavia no paso X" se comprueba con la cota
  //    superior; usar la inferior aca es el bug clasico.
  expect hi <= d.claim_deadline

  // 5. Un unico output al vesting, con el datum correcto.
  expect [vest] = outputs_to_script(self, vesting_script)
  expect InlineDatum(vraw) = vest.datum
  expect vd: VestingDatum = vraw

  and {
    lovelace_of(vest.value) >= d.amount,
    vd.beneficiary == d.beneficiary,
    vd.total == d.amount,
    vd.duration == d.vesting_duration,
    // El `start` cae dentro del rango de validez: el autor de la tx no puede
    // antedatar el stream para desbloquearlo antes de tiempo.
    vd.start >= lo,
    vd.start <= hi,
  }
}

// ---------------------------------------------------------------- reclaim --

/// El financiador recupera la asignacion vencida. No hace falta comprobar a
/// donde va el dinero: el financiador firma la tx. Lo que el validador
/// protege es al beneficiario, impidiendo el retiro antes del deadline.
fn reclaim(d: AllocationDatum, self: Transaction) -> Bool {
  expect signed_by(self, d.funder)
  expect Some(lo) = lower_bound(self)
  lo > d.claim_deadline
}

// ------------------------------------------------------------------- tests --
// Los tests propios son requisito de las reglas. Minimo a cubrir:
//
//   - claim_ok: asignacion consumida, vesting creado con el datum correcto.
//   - claim_sin_firma_del_beneficiario: falla.
//   - claim_con_beneficiary_del_vesting_cambiado: falla.
//   - claim_con_total_menor_al_amount: falla.
//   - claim_con_duration_acortada: falla.
//   - claim_con_start_antedatado (fuera del rango): falla.
//   - claim_con_rango_de_validez_infinito: falla.
//   - claim_con_dos_asignaciones_y_un_vesting: falla (double satisfaction).
//   - claim_despues_del_deadline: falla.
//   - reclaim_antes_del_deadline: falla.
//   - reclaim_despues_del_deadline: pasa.
