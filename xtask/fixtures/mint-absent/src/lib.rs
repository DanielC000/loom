pub fn forge() {
    let _ = loom_authz::Human::mint();
    let _ = loom_authz::Elevated::mint();
    let _ = loom_authz::Agent::mint();
}
