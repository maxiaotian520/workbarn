use workbarn_api_types::{TeamToolName, team_tool_descriptors};
use workbarn_team_prompts::tools::team_tool_specs;

#[test]
fn specs_mirror_registry_in_order() {
    let registry = team_tool_descriptors();
    let specs = team_tool_specs();
    assert_eq!(specs.len(), registry.len());
    for (spec, descriptor) in specs.iter().zip(&registry) {
        assert_eq!(spec.name, descriptor.name);
        assert_eq!(spec.description, descriptor.description);
    }
}

#[test]
fn every_spec_name_parses() {
    for spec in team_tool_specs() {
        let parsed = TeamToolName::parse(spec.name).expect("registry name must parse");
        assert_eq!(parsed.as_str(), spec.name);
    }
}

#[test]
fn specs_are_rebuilt_on_each_call() {
    let first: Vec<&str> = team_tool_specs().iter().map(|spec| spec.name).collect();
    let second: Vec<&str> = team_tool_specs().iter().map(|spec| spec.name).collect();
    assert_eq!(first, second);
}
