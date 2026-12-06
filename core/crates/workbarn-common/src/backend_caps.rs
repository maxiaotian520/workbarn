//! What an agent backend is known to support, and how we learned it.

/// MCP transports a backend accepts.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct McpTransportCapabilities {
    pub stdio: bool,
    pub sse: bool,
    pub streamable_http: bool,
}

/// Where a set of resolved capabilities came from.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum CapabilityOrigin {
    DirectDescriptor,
    InternalDescriptor,
    AcpHandshake,
    #[default]
    Unknown,
}

impl CapabilityOrigin {
    /// A stable label for logs.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::DirectDescriptor => "direct_descriptor",
            Self::InternalDescriptor => "internal_descriptor",
            Self::AcpHandshake => "acp_handshake",
            Self::Unknown => "unknown",
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ResolvedBackendCapabilities {
    pub mcp: McpTransportCapabilities,
    pub cli_fallback: bool,
    pub origin: CapabilityOrigin,
}
